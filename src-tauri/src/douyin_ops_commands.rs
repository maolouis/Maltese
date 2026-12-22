// T-61（2.1.1 精简 MVP）：抖音运营 AI 只读指令 + 回复提案确认/提交/回读编排。
//
// 模块边界：
// - 纯状态机在 `douyin_ops_proposals`；这里只做协议解析、目标解析、提交前
//   recheck、唯一实发出口调用、回读判定、审计和 Tauri 命令壳。
// - 编排函数都接收 `DouyinOpsCli`，单测用假 CLI 验证「零未确认提交、零自动实发」；
//   真实实现 `CliOps` 只包装 `douyin_open_cli` 的只读函数和唯一写函数
//   `execute_comment_reply`。
// - 旧的 `douyin_cli_comment_reply`（调用方自证 confirmed）已锁定为报错，不再可达实发。

use crate::douyin_open_cli::{
    cli_version, execute_comment_reply, locate_cli, probe_comment_capability, validate_reply_text,
    CommentReplyFailure, CommentReplyFailureKind, DouyinAuthStatus, DouyinComment,
    DouyinCommentCapability, DouyinCommentPage, DouyinError, DouyinProfile, DouyinReplyComment,
    DouyinVideo, DouyinVideoList, DouyinWriteResult,
};
use crate::douyin_ops_proposals::{
    hash_account_id, normalize_match_text, text_digest, ProposalDraft, ProposalStore, ProposalView,
    ReadbackVerdict, SubmitOutcome, SubmitTicket, DOUYIN_OPS_PROTOCOL, MAX_FETCH_COMMENTS,
    MAX_FETCH_PAGES,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

pub const DOUYIN_OPS_PLUGIN_ID: &str = "douyin-open-cli";
pub const MAX_COMMENT_TEXT_RETURN: usize = 200;
pub const MAX_COMMENT_PREVIEW_RETURN: usize = 120;
pub const MAX_CANDIDATE_RETURN: usize = 10;
pub const MAX_COMMENT_RETURN: usize = 30;
pub const VIDEO_LOOKUP_COUNT: u32 = 30;
const AUDIT_FILE_MAX_BYTES: u64 = 1024 * 1024;

pub const CLI_COMMENT_UNSUPPORTED_MESSAGE: &str =
    "当前抖音 CLI 不支持 comment 命令（comment list / comment reply）；只读数据和提案可以查看，真实回复需要等待支持 comment 与真实确认回读的兼容版本 CLI。";

// ---------------------------------------------------------------------------
// CLI 抽象
// ---------------------------------------------------------------------------

pub trait DouyinOpsCli {
    fn comment_capabilities(&self) -> Result<DouyinCommentCapability, DouyinError>;
    fn auth_status(&self) -> Result<DouyinAuthStatus, DouyinError>;
    fn profile(&self) -> Result<DouyinProfile, DouyinError>;
    fn videos(&self, count: u32) -> Result<DouyinVideoList, DouyinError>;
    fn comments(
        &self,
        video_id: &str,
        page_size: u32,
        page_token: Option<&str>,
    ) -> Result<DouyinCommentPage, DouyinError>;
    fn write_comment_reply(
        &self,
        video_id: &str,
        comment_id: &str,
        text: &str,
    ) -> Result<DouyinWriteResult, CommentReplyFailure>;
}

pub struct CliOps {
    pub exe: PathBuf,
}

impl DouyinOpsCli for CliOps {
    fn comment_capabilities(&self) -> Result<DouyinCommentCapability, DouyinError> {
        Ok(probe_comment_capability(&self.exe))
    }

    fn auth_status(&self) -> Result<DouyinAuthStatus, DouyinError> {
        crate::douyin_open_cli::auth_status(&self.exe)
    }

    fn profile(&self) -> Result<DouyinProfile, DouyinError> {
        crate::douyin_open_cli::profile(&self.exe)
    }

    fn videos(&self, count: u32) -> Result<DouyinVideoList, DouyinError> {
        crate::douyin_open_cli::videos(&self.exe, count)
    }

    fn comments(
        &self,
        video_id: &str,
        page_size: u32,
        page_token: Option<&str>,
    ) -> Result<DouyinCommentPage, DouyinError> {
        crate::douyin_open_cli::comments(&self.exe, video_id, page_size, page_token)
    }

    fn write_comment_reply(
        &self,
        video_id: &str,
        comment_id: &str,
        text: &str,
    ) -> Result<DouyinWriteResult, CommentReplyFailure> {
        execute_comment_reply(&self.exe, video_id, comment_id, text)
    }
}

// ---------------------------------------------------------------------------
// 入口门禁与能力
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PluginGate {
    pub installed: bool,
    pub disabled: bool,
}

pub fn window_can_confirm(label: &str) -> bool {
    matches!(label, "main" | "plugin" | "pinned")
}

pub fn window_can_ai(label: &str) -> bool {
    matches!(label, "main" | "pinned")
}

fn non_interactive_strict() -> DouyinError {
    DouyinError::with_detail(
        "NON_INTERACTIVE_STRICT",
        "这个操作只能在桌宠聊天或固定页里发起；当前来源不可用，未访问抖音。",
        "需要 window=main|pinned、source=pet-chat 且带有效 requestId",
    )
}

fn cli_not_installed() -> DouyinError {
    DouyinError::with_detail(
        "CLI_NOT_INSTALLED",
        "还没有安装抖音开放 CLI。点「安装 CLI」即可自动安装。",
        "未找到 %LOCALAPPDATA%\\douyin-open-cli\\bin\\douyin-open-cli.exe",
    )
}

pub fn check_gate(gate: &PluginGate) -> Result<(), DouyinError> {
    if !gate.installed {
        return Err(DouyinError::new(
            "PLUGIN_NOT_INSTALLED",
            "还没有安装「抖音运营」插件，请先安装并启用插件。",
        ));
    }
    if gate.disabled {
        return Err(DouyinError::new(
            "PLUGIN_DISABLED",
            "「抖音运营」插件已停用，请先在插件页重新启用。",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DouyinOpsCapabilities {
    pub plugin_installed: bool,
    pub plugin_enabled: bool,
    pub cli_installed: bool,
    pub cli_version: Option<String>,
    pub comment_list: bool,
    pub comment_reply: bool,
    pub logged_in: bool,
    pub nickname: Option<String>,
    pub can_read: bool,
    pub can_propose: bool,
    pub can_submit: bool,
    pub block_code: Option<String>,
    pub block_message: Option<String>,
}

fn set_block(caps: &mut DouyinOpsCapabilities, code: &str, message: impl Into<String>) {
    if caps.block_code.is_none() {
        caps.block_code = Some(code.to_string());
        caps.block_message = Some(message.into());
    }
}

pub fn evaluate_capabilities<C: DouyinOpsCli>(
    cli: Option<&C>,
    gate: &PluginGate,
    cli_version: Option<String>,
) -> DouyinOpsCapabilities {
    let mut caps = DouyinOpsCapabilities {
        plugin_installed: gate.installed,
        plugin_enabled: gate.installed && !gate.disabled,
        cli_installed: cli.is_some(),
        cli_version,
        ..DouyinOpsCapabilities::default()
    };
    if !gate.installed {
        set_block(&mut caps, "PLUGIN_NOT_INSTALLED", "还没有安装「抖音运营」插件。");
        return caps;
    }
    if gate.disabled {
        set_block(&mut caps, "PLUGIN_DISABLED", "「抖音运营」插件已停用。");
        return caps;
    }
    let Some(cli) = cli else {
        set_block(&mut caps, "CLI_NOT_INSTALLED", "还没有安装抖音开放 CLI。");
        return caps;
    };
    let capability = cli.comment_capabilities().unwrap_or_default();
    caps.comment_list = capability.comment_list;
    caps.comment_reply = capability.comment_reply;

    let mut auth_ok = false;
    match cli.auth_status() {
        Ok(status) => {
            let logged = status.logged_in
                && !status.token_expired
                && !status.reauthorization_required
                && status
                    .open_id
                    .as_deref()
                    .map(|id| !id.trim().is_empty())
                    .unwrap_or(false);
            caps.logged_in = logged;
            if !logged {
                if status.token_expired || status.reauthorization_required {
                    set_block(&mut caps, "AUTH_EXPIRED", "登录已过期或需要重新授权，请重新扫码登录。");
                } else {
                    set_block(&mut caps, "NOT_LOGGED_IN", "还没有登录抖音账号，请先扫码登录。");
                }
            } else if !status.missing_scopes.is_empty() {
                set_block(
                    &mut caps,
                    "SCOPE_MISSING",
                    format!("缺少授权权限：{}，请重新授权。", status.missing_scopes.join("、")),
                );
            } else {
                auth_ok = true;
                caps.nickname = cli
                    .profile()
                    .ok()
                    .map(|profile| profile.nickname.trim().to_string())
                    .filter(|nickname| !nickname.is_empty());
            }
        }
        Err(error) => {
            caps.logged_in = false;
            let code = match error.code.as_str() {
                "NOT_LOGGED_IN" | "AUTH_PENDING" | "AUTH_REFRESH_FAILED" => error.code.as_str(),
                _ => "NOT_LOGGED_IN",
            };
            set_block(&mut caps, code, error.message);
        }
    }
    caps.can_read = caps.logged_in && auth_ok;
    caps.can_propose = caps.can_read && caps.comment_list && caps.comment_reply;
    caps.can_submit = caps.can_propose;
    if caps.can_read && (!caps.comment_list || !caps.comment_reply) {
        set_block(&mut caps, "CLI_COMMENT_UNSUPPORTED", CLI_COMMENT_UNSUPPORTED_MESSAGE);
    }
    caps
}

// ---------------------------------------------------------------------------
// 鉴权与目标解析
// ---------------------------------------------------------------------------

pub struct AuthContext {
    pub open_id: String,
    pub nickname: String,
}

fn require_auth<C: DouyinOpsCli + ?Sized>(cli: &C) -> Result<AuthContext, DouyinError> {
    let status = cli.auth_status()?;
    if !status.logged_in {
        return Err(DouyinError::new(
            "NOT_LOGGED_IN",
            "还没有登录抖音账号，请先扫码登录。",
        ));
    }
    if status.token_expired || status.reauthorization_required {
        return Err(DouyinError::new(
            "AUTH_EXPIRED",
            "登录已过期或需要重新授权，请重新扫码登录。",
        ));
    }
    if !status.missing_scopes.is_empty() {
        return Err(DouyinError::with_detail(
            "SCOPE_MISSING",
            format!("缺少授权权限：{}，请重新授权。", status.missing_scopes.join("、")),
            status.missing_scopes.join(","),
        ));
    }
    let open_id = status
        .open_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            DouyinError::new("NOT_LOGGED_IN", "还没有登录抖音账号，请先扫码登录。")
        })?;
    let nickname = cli
        .profile()
        .ok()
        .map(|profile| profile.nickname.trim().to_string())
        .filter(|nickname| !nickname.is_empty())
        .unwrap_or_else(|| "抖音账号".to_string());
    Ok(AuthContext { open_id, nickname })
}

fn require_comment_capability<C: DouyinOpsCli + ?Sized>(
    cli: &C,
) -> Result<DouyinCommentCapability, DouyinError> {
    let capability = cli.comment_capabilities().unwrap_or_default();
    if !capability.comment_list || !capability.comment_reply {
        return Err(DouyinError::new(
            "CLI_COMMENT_UNSUPPORTED",
            CLI_COMMENT_UNSUPPORTED_MESSAGE,
        ));
    }
    Ok(capability)
}

pub fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut output: String = text.chars().take(max).collect();
    output.push('…');
    output
}

fn normalize_author(name: &str) -> String {
    name.chars()
        .filter(|ch| !ch.is_whitespace())
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

fn latest_video_in(videos: &[DouyinVideo]) -> Option<DouyinVideo> {
    if videos.is_empty() {
        return None;
    }
    let has_time = videos.iter().any(|video| video.create_time > 0);
    if !has_time {
        return videos.first().cloned();
    }
    videos
        .iter()
        .max_by(|left, right| {
            left.create_time
                .cmp(&right.create_time)
                .then_with(|| right.id.cmp(&left.id))
        })
        .cloned()
}

fn resolve_video<C: DouyinOpsCli + ?Sized>(
    cli: &C,
    requested: Option<&str>,
) -> Result<DouyinVideo, DouyinError> {
    let requested = requested.map(str::trim).filter(|value| !value.is_empty());
    let is_latest = requested.is_none() || matches!(requested, Some(value) if value.eq_ignore_ascii_case("latest"));
    if is_latest {
        let list = cli.videos(VIDEO_LOOKUP_COUNT)?;
        return latest_video_in(&list.videos).ok_or_else(|| {
            DouyinError::new("NO_VIDEO", "这个账号下没有可用的作品，无法生成回复提案。")
        });
    }
    let video_id = requested.unwrap_or_default();
    let found = cli
        .videos(VIDEO_LOOKUP_COUNT)
        .ok()
        .and_then(|list| list.videos.into_iter().find(|video| video.id == video_id));
    Ok(found.unwrap_or_else(|| DouyinVideo {
        id: video_id.to_string(),
        title: format!("作品 {video_id}"),
        ..DouyinVideo::default()
    }))
}

fn fetch_comments<C: DouyinOpsCli + ?Sized>(
    cli: &C,
    video_id: &str,
) -> Result<Vec<DouyinComment>, DouyinError> {
    let mut collected: Vec<DouyinComment> = Vec::new();
    let mut token: Option<String> = None;
    for _ in 0..MAX_FETCH_PAGES {
        let page = cli.comments(video_id, 50, token.as_deref())?;
        let expected_total = page.total;
        let has_more = page.has_more;
        let next_cursor = page.cursor.clone();
        collected.extend(page.comments);
        if collected.len() >= MAX_FETCH_COMMENTS {
            break;
        }
        if !has_more {
            break;
        }
        let Some(next) = next_cursor.filter(|value| !value.trim().is_empty()) else {
            break;
        };
        if token.as_deref() == Some(next.as_str()) {
            break;
        }
        token = Some(next);
        if expected_total > 0 && collected.len() >= expected_total as usize {
            break;
        }
    }
    collected.truncate(MAX_FETCH_COMMENTS);
    Ok(collected)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CandidateSummary {
    pub comment_id: String,
    pub author: String,
    pub create_time: i64,
    pub summary: String,
}

fn candidate_from_comment(comment: &DouyinComment) -> CandidateSummary {
    CandidateSummary {
        comment_id: comment.cid.clone(),
        author: comment.nickname.clone(),
        create_time: comment.create_time,
        summary: truncate_chars(&comment.text, 60),
    }
}

fn candidates_detail(comments: &[DouyinComment]) -> String {
    let candidates: Vec<CandidateSummary> = comments
        .iter()
        .take(MAX_CANDIDATE_RETURN)
        .map(candidate_from_comment)
        .collect();
    serde_json::to_string(&candidates).unwrap_or_default()
}

fn select_target<'a>(
    comments: &'a [DouyinComment],
    comment_id: &str,
    comment_author: &str,
) -> Result<&'a DouyinComment, DouyinError> {
    if !comment_id.is_empty() {
        return comments
            .iter()
            .find(|comment| comment.cid == comment_id)
            .ok_or_else(|| {
                DouyinError::with_detail(
                    "TARGET_NOT_FOUND",
                    "没有在当前作品的评论里找到目标评论，请先读取评论确认。",
                    format!("commentId={comment_id}"),
                )
            });
    }
    if !comment_author.is_empty() {
        let wanted = normalize_author(comment_author);
        let hits: Vec<&DouyinComment> = comments
            .iter()
            .filter(|comment| normalize_author(&comment.nickname) == wanted)
            .collect();
        return match hits.len() {
            0 => Err(DouyinError::with_detail(
                "TARGET_NOT_FOUND",
                "没有找到这个作者的评论，请先读取评论确认作者昵称。",
                format!("commentAuthor={comment_author}"),
            )),
            1 => Ok(hits[0]),
            _ => Err(DouyinError::with_detail(
                "TARGET_AMBIGUOUS",
                "有多条评论来自这个作者，请用 commentId 精确指定要回复哪一条。",
                candidates_detail(comments),
            )),
        };
    }
    Err(DouyinError::with_detail(
        "TARGET_REQUIRED",
        "请说明要回复哪条评论：提供 commentId，或用 commentAuthor 指定评论作者。",
        candidates_detail(comments),
    ))
}

// ---------------------------------------------------------------------------
// AI 只读指令协议
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AiEnvelope {
    protocol: String,
    ingress: AiIngress,
    command: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiIngress {
    source: String,
    request_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VideosListArgs {
    action: String,
    count: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommentsListArgs {
    action: String,
    video: Option<String>,
    page_size: Option<u32>,
    page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReplyProposeArgs {
    action: String,
    video: Option<String>,
    comment_id: Option<String>,
    comment_author: Option<String>,
    text: String,
}

enum AiAction {
    VideosList {
        count: Option<u32>,
    },
    CommentsList {
        video: Option<String>,
        page_size: Option<u32>,
        page_token: Option<String>,
    },
    ReplyPropose {
        video: Option<String>,
        comment_id: Option<String>,
        comment_author: Option<String>,
        text: String,
    },
}

fn invalid_ai_args(detail: &str) -> DouyinError {
    DouyinError::with_detail(
        "INVALID_ARGUMENT",
        "AI 指令格式不合法或包含未允许的字段。",
        detail,
    )
}

pub fn valid_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 128
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ':'))
}

fn parse_ai_envelope(payload: &Value) -> Result<AiEnvelope, DouyinError> {
    let protocol = payload.get("protocol").and_then(Value::as_str);
    if protocol != Some(DOUYIN_OPS_PROTOCOL) {
        return Err(DouyinError::with_detail(
            "UNSUPPORTED_PROTOCOL",
            "不支持的抖音 AI 指令协议版本。",
            format!("期望 {DOUYIN_OPS_PROTOCOL}"),
        ));
    }
    let envelope: AiEnvelope = serde_json::from_value(payload.clone())
        .map_err(|error| invalid_ai_args(&error.to_string()))?;
    if envelope.ingress.source != "pet-chat" || !valid_request_id(&envelope.ingress.request_id) {
        return Err(non_interactive_strict());
    }
    Ok(envelope)
}

fn parse_ai_action(command: &Value) -> Result<AiAction, DouyinError> {
    let Some(object) = command.as_object() else {
        return Err(invalid_ai_args("command 必须是对象"));
    };
    let Some(action) = object.get("action").and_then(Value::as_str) else {
        return Err(invalid_ai_args("缺少字符串 action"));
    };
    match action {
        "videos.list" => {
            let args: VideosListArgs = serde_json::from_value(command.clone())
                .map_err(|error| invalid_ai_args(&error.to_string()))?;
            Ok(AiAction::VideosList { count: args.count })
        }
        "comments.list" => {
            let args: CommentsListArgs = serde_json::from_value(command.clone())
                .map_err(|error| invalid_ai_args(&error.to_string()))?;
            Ok(AiAction::CommentsList {
                video: args.video,
                page_size: args.page_size,
                page_token: args.page_token,
            })
        }
        "reply.propose" => {
            let args: ReplyProposeArgs = serde_json::from_value(command.clone())
                .map_err(|error| invalid_ai_args(&error.to_string()))?;
            Ok(AiAction::ReplyPropose {
                video: args.video,
                comment_id: args.comment_id,
                comment_author: args.comment_author,
                text: args.text,
            })
        }
        "reply.confirm" | "reply.submit" | "reply.readback" | "proposal.confirm"
        | "proposal.submit" | "proposal.cancel" | "comment.create" | "comment.reply"
        | "comment.delete" | "reply.delete" | "video.publish" => Err(DouyinError::new(
            "ACTION_NOT_ALLOWED",
            "AI 只能读取数据或生成待回复提案，不能确认、提交、发布或删除内容。",
        )),
        _ => Err(DouyinError::new(
            "ACTION_NOT_ALLOWED",
            "该动作不在 AI 只读指令白名单内。",
        )),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VideoSummary {
    pub id: String,
    pub title: String,
    pub create_time: i64,
    pub comment_count: i64,
    pub share_url: Option<String>,
}

fn video_summary(video: &DouyinVideo) -> VideoSummary {
    VideoSummary {
        id: video.id.clone(),
        title: video.title.clone(),
        create_time: video.create_time,
        comment_count: video.comment_count,
        share_url: video.share_url.clone(),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommentSummary {
    pub comment_id: String,
    pub author: String,
    pub text: String,
    pub create_time: i64,
    pub reply_count: i64,
}

fn comment_summary(comment: &DouyinComment) -> CommentSummary {
    CommentSummary {
        comment_id: comment.cid.clone(),
        author: comment.nickname.clone(),
        text: truncate_chars(&comment.text, MAX_COMMENT_TEXT_RETURN),
        create_time: comment.create_time,
        reply_count: comment.reply_count,
    }
}

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiCommandResult {
    pub ok: bool,
    pub protocol: String,
    pub action: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposal: Option<ProposalView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub videos: Option<Vec<VideoSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comments: Option<Vec<CommentSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidates: Option<Vec<CandidateSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_more: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    pub message: String,
}

fn ok_result(action: &str, status: &str, message: impl Into<String>) -> AiCommandResult {
    AiCommandResult {
        ok: true,
        protocol: DOUYIN_OPS_PROTOCOL.to_string(),
        action: action.to_string(),
        status: status.to_string(),
        message: message.into(),
        ..AiCommandResult::default()
    }
}

pub fn handle_ai_command<C: DouyinOpsCli + ?Sized>(
    cli: Option<&C>,
    gate: &PluginGate,
    window_label: &str,
    payload: &Value,
    store: &ProposalStore,
    now: i64,
) -> Result<AiCommandResult, DouyinError> {
    let envelope = parse_ai_envelope(payload)?;
    if !window_can_ai(window_label) {
        return Err(non_interactive_strict());
    }
    let action = parse_ai_action(&envelope.command)?;
    check_gate(gate)?;
    let Some(cli) = cli else {
        return Err(cli_not_installed());
    };
    match action {
        AiAction::VideosList { count } => {
            require_auth(cli)?;
            let count = count.unwrap_or(10).clamp(1, 30);
            let list = cli.videos(count)?;
            let summaries: Vec<VideoSummary> = list.videos.iter().map(video_summary).collect();
            let mut result = ok_result(
                "videos.list",
                "ok",
                format!("读到 {} 条作品（只读）。", summaries.len()),
            );
            result.videos = Some(summaries);
            result.warning = list.warning;
            Ok(result)
        }
        AiAction::CommentsList {
            video,
            page_size,
            page_token,
        } => {
            require_auth(cli)?;
            require_comment_capability(cli)?;
            let resolved = resolve_video(cli, video.as_deref())?;
            let page_size = page_size.unwrap_or(20).clamp(1, 50);
            let token = page_token
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            let page = cli.comments(&resolved.id, page_size, token.as_deref())?;
            let summaries: Vec<CommentSummary> = page
                .comments
                .iter()
                .take(MAX_COMMENT_RETURN)
                .map(comment_summary)
                .collect();
            let mut result = ok_result(
                "comments.list",
                "ok",
                format!(
                    "读到作品《{}》下 {} 条评论（只读）；回复请先调用 reply.propose 生成待确认提案。",
                    truncate_chars(&resolved.title, 30),
                    summaries.len()
                ),
            );
            result.comments = Some(summaries);
            result.has_more = Some(page.has_more);
            result.cursor = page.cursor;
            Ok(result)
        }
        AiAction::ReplyPropose {
            video,
            comment_id,
            comment_author,
            text,
        } => {
            let auth = require_auth(cli)?;
            require_comment_capability(cli)?;
            let reply_text = validate_reply_text(&text).map_err(DouyinError::from)?;
            let resolved = resolve_video(cli, video.as_deref())?;
            let comments = fetch_comments(cli, &resolved.id)?;
            let comment_id = comment_id
                .as_deref()
                .map(str::trim)
                .unwrap_or_default()
                .to_string();
            let comment_author = comment_author
                .as_deref()
                .map(str::trim)
                .unwrap_or_default()
                .to_string();
            let target = select_target(&comments, &comment_id, &comment_author)?;
            let draft = ProposalDraft {
                account_open_id: auth.open_id,
                account_nickname: auth.nickname,
                video_id: resolved.id.clone(),
                video_title: resolved.title.clone(),
                video_share_url: resolved.share_url.clone(),
                comment_id: target.cid.clone(),
                comment_author: target.nickname.clone(),
                comment_text: target.text.clone(),
                reply_text,
                source_channel: "pet-chat".to_string(),
                source_window: window_label.to_string(),
                source_request_id: envelope.ingress.request_id.clone(),
            };
            let proposal = store.propose(draft, now).map_err(DouyinError::from)?;
            let mut result = ok_result(
                "reply.propose",
                "awaiting_confirmation",
                "已生成回复提案，等待你在「抖音运营」里核对并确认；我没有直接发送。",
            );
            result.proposal = Some(proposal);
            Ok(result)
        }
    }
}

// ---------------------------------------------------------------------------
// 面板手动提案（不经过 AI 协议，但走同一状态机）
// ---------------------------------------------------------------------------

pub fn create_panel_proposal<C: DouyinOpsCli + ?Sized>(
    cli: &C,
    gate: &PluginGate,
    window_label: &str,
    video_id: &str,
    comment_id: &str,
    text: &str,
    store: &ProposalStore,
    now: i64,
) -> Result<ProposalView, DouyinError> {
    if !window_can_confirm(window_label) {
        return Err(non_interactive_strict());
    }
    check_gate(gate)?;
    let auth = require_auth(cli)?;
    require_comment_capability(cli)?;
    let reply_text = validate_reply_text(text).map_err(DouyinError::from)?;
    let video_id = video_id.trim();
    let comment_id = comment_id.trim();
    if video_id.is_empty() || comment_id.is_empty() {
        return Err(DouyinError::new(
            "INVALID_ARGUMENT",
            "缺少要回复的作品或评论 ID。",
        ));
    }
    let video = cli
        .videos(VIDEO_LOOKUP_COUNT)
        .ok()
        .and_then(|list| list.videos.into_iter().find(|video| video.id == video_id))
        .unwrap_or_else(|| DouyinVideo {
            id: video_id.to_string(),
            title: format!("作品 {video_id}"),
            ..DouyinVideo::default()
        });
    let comments = fetch_comments(cli, video_id)?;
    let target = comments
        .iter()
        .find(|comment| comment.cid == comment_id)
        .ok_or_else(|| {
            DouyinError::with_detail(
                "TARGET_NOT_FOUND",
                "没有在当前作品的评论里找到目标评论，请刷新评论后重试。",
                format!("commentId={comment_id}"),
            )
        })?;
    let draft = ProposalDraft {
        account_open_id: auth.open_id,
        account_nickname: auth.nickname,
        video_id: video.id.clone(),
        video_title: video.title.clone(),
        video_share_url: video.share_url.clone(),
        comment_id: target.cid.clone(),
        comment_author: target.nickname.clone(),
        comment_text: target.text.clone(),
        reply_text,
        source_channel: "panel".to_string(),
        source_window: window_label.to_string(),
        source_request_id: format!("panel-{now}"),
    };
    store.propose(draft, now).map_err(DouyinError::from)
}

// ---------------------------------------------------------------------------
// 提交、回读判定
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ReadbackPolicy {
    /// 首次回读立即执行；之后按这些延迟重试（毫秒），总尝试次数 = 1 + len。
    pub retry_delays_ms: Vec<u64>,
}

impl Default for ReadbackPolicy {
    fn default() -> Self {
        Self {
            retry_delays_ms: vec![3000, 8000],
        }
    }
}

static SUBMIT_LOCK: Mutex<()> = Mutex::new(());

fn matching_replies<'a>(
    replies: &'a [DouyinReplyComment],
    account_nickname: &str,
    reply_text: &str,
) -> Vec<&'a DouyinReplyComment> {
    let wanted_text = normalize_match_text(reply_text);
    let wanted_author = normalize_author(account_nickname);
    replies
        .iter()
        .filter(|reply| {
            normalize_match_text(&reply.text) == wanted_text
                && normalize_author(&reply.nickname) == wanted_author
        })
        .collect()
}

fn readback_once<C: DouyinOpsCli + ?Sized>(
    cli: &C,
    ticket: &SubmitTicket,
    account_nickname: &str,
    baseline_cids: &[String],
    baseline_match_count: usize,
    receipt_comment_id: Option<&str>,
) -> Result<ReadbackVerdict, DouyinError> {
    let comments = fetch_comments(cli, &ticket.video_id)?;
    let Some(target) = comments
        .iter()
        .find(|comment| comment.cid == ticket.comment_id)
    else {
        return Ok(ReadbackVerdict::Unverified {
            reason: "回读时没有找到目标评论（可能已删除或当前不可见）。".to_string(),
        });
    };
    if let Some(receipt) = receipt_comment_id.map(str::trim).filter(|id| !id.is_empty()) {
        let hits: Vec<&DouyinReplyComment> = target
            .reply_comments
            .iter()
            .filter(|reply| reply.cid == receipt)
            .collect();
        return Ok(match hits.len() {
            1 => ReadbackVerdict::Verified {
                receipt_comment_id: Some(receipt.to_string()),
            },
            count => ReadbackVerdict::Unverified {
                reason: format!(
                    "回执 ID 在目标评论的回复列表中命中 {count} 条（需要唯一命中）。"
                ),
            },
        });
    }
    let matches = matching_replies(&target.reply_comments, account_nickname, &ticket.reply_text);
    let new_cids: Vec<String> = matches
        .iter()
        .filter(|reply| !reply.cid.is_empty() && !baseline_cids.contains(&reply.cid))
        .map(|reply| reply.cid.clone())
        .collect();
    if new_cids.len() == 1 {
        return Ok(ReadbackVerdict::Verified {
            receipt_comment_id: Some(new_cids[0].clone()),
        });
    }
    if !new_cids.is_empty() {
        return Ok(ReadbackVerdict::Unverified {
            reason: "相对基线新增了多条匹配回复，无法唯一确认。".to_string(),
        });
    }
    let with_cid = matches
        .iter()
        .filter(|reply| !reply.cid.is_empty())
        .count();
    if with_cid == 0 && matches.len() == baseline_match_count + 1 {
        return Ok(ReadbackVerdict::Verified {
            receipt_comment_id: None,
        });
    }
    let reason = if matches.is_empty() {
        "评论列表中还没有读到这条回复（或当前 CLI 不返回回复明细）。".to_string()
    } else if with_cid == 0 {
        format!(
            "匹配到 {} 条同文本回复，与基线 {} 条相比没有唯一新增。",
            matches.len(),
            baseline_match_count
        )
    } else {
        "没有发现相对基线新增的匹配回复。".to_string()
    };
    Ok(ReadbackVerdict::Unverified { reason })
}

#[allow(clippy::too_many_arguments)]
pub fn submit_proposal_with<C: DouyinOpsCli + ?Sized, F: Fn(u64)>(
    cli: Option<&C>,
    gate: &PluginGate,
    window_label: &str,
    id: &str,
    store: &ProposalStore,
    now: i64,
    policy: &ReadbackPolicy,
    sleep: &F,
) -> Result<ProposalView, DouyinError> {
    if !window_can_confirm(window_label) {
        return Err(non_interactive_strict());
    }
    // 1. 状态机先确认提案已 confirmed 且在有效期内；未确认直接报错，绝不进入提交。
    let ticket = store.inspect_for_submit(id, now).map_err(DouyinError::from)?;

    // 2-6. 插件 / CLI / 能力 / 账号 / 目标复核；任一失败 → confirmed → blocked，未发送。
    if let Err(error) = check_gate(gate) {
        return Ok(store.mark_blocked(id, &error.code, &error.message, now)?);
    }
    let Some(cli) = cli else {
        let error = cli_not_installed();
        return Ok(store.mark_blocked(id, &error.code, &error.message, now)?);
    };
    let capability = cli.comment_capabilities().unwrap_or_default();
    if !capability.comment_list || !capability.comment_reply {
        return Ok(store.mark_blocked(id, "CLI_COMMENT_UNSUPPORTED", CLI_COMMENT_UNSUPPORTED_MESSAGE, now)?);
    }
    let status = match cli.auth_status() {
        Ok(status) => status,
        Err(error) => return Ok(store.mark_blocked(id, &error.code, &error.message, now)?),
    };
    if !status.logged_in {
        return Ok(store.mark_blocked(
            id,
            "NOT_LOGGED_IN",
            "还没有登录抖音账号，请先扫码登录。",
            now,
        )?);
    }
    if status.token_expired || status.reauthorization_required {
        return Ok(store.mark_blocked(
            id,
            "AUTH_EXPIRED",
            "登录已过期或需要重新授权，请重新扫码登录。",
            now,
        )?);
    }
    if !status.missing_scopes.is_empty() {
        return Ok(store.mark_blocked(
            id,
            "SCOPE_MISSING",
            format!("缺少授权权限：{}，请重新授权。", status.missing_scopes.join("、")),
            now,
        )?);
    }
    let current_open_id = status
        .open_id
        .as_deref()
        .map(str::trim)
        .unwrap_or_default();
    if current_open_id.is_empty() || current_open_id != ticket.account_open_id {
        return Ok(store.mark_blocked(
            id,
            "ACCOUNT_CHANGED",
            "当前登录账号与提案账号不一致，请重新生成提案。",
            now,
        )?);
    }
    let account_nickname = cli
        .profile()
        .ok()
        .map(|profile| profile.nickname.trim().to_string())
        .filter(|nickname| !nickname.is_empty())
        .unwrap_or_else(|| ticket.account_nickname.clone());
    let comments = match fetch_comments(cli, &ticket.video_id) {
        Ok(comments) => comments,
        Err(error) => return Ok(store.mark_blocked(id, &error.code, &error.message, now)?),
    };
    let Some(target) = comments
        .iter()
        .find(|comment| comment.cid == ticket.comment_id)
    else {
        return Ok(store.mark_blocked(
            id,
            "TARGET_NOT_FOUND",
            "目标评论已不存在，请重新生成提案。",
            now,
        )?);
    };
    if target.nickname.trim() != ticket.comment_author {
        return Ok(store.mark_blocked(
            id,
            "TARGET_CHANGED",
            "目标评论作者已变化，请重新生成提案。",
            now,
        )?);
    }
    if text_digest(&target.text) != ticket.comment_digest {
        return Ok(store.mark_blocked(
            id,
            "TARGET_CHANGED",
            "目标评论内容已变化，请重新生成提案。",
            now,
        )?);
    }
    if let Err(error) = validate_reply_text(&ticket.reply_text) {
        return Ok(store.mark_blocked(id, &error.code, &error.message, now)?);
    }
    if text_digest(&ticket.reply_text) != ticket.reply_digest {
        return Ok(store.mark_blocked(
            id,
            "TARGET_CHANGED",
            "回复文本摘要不一致，请重新生成提案。",
            now,
        )?);
    }
    let baseline_matches = matching_replies(&target.reply_comments, &account_nickname, &ticket.reply_text);
    let baseline_cids: Vec<String> = baseline_matches
        .iter()
        .filter(|reply| !reply.cid.is_empty())
        .map(|reply| reply.cid.clone())
        .collect();
    let baseline_count = baseline_matches.len();

    // 7. 单次消费 confirmed → submitting；并发只有一个请求能拿到写权限。
    let consumed = store.consume_for_submit(id, now).map_err(DouyinError::from)?;
    store.set_submit_baseline(id, baseline_cids.clone(), baseline_count)?;

    // 8. 全局写锁内执行唯一写调用 + 回读（最多 3 次）。
    let _guard = SUBMIT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match cli.write_comment_reply(&consumed.video_id, &consumed.comment_id, &consumed.reply_text) {
        Ok(write_result) => {
            let mut delays: Vec<u64> = Vec::with_capacity(1 + policy.retry_delays_ms.len());
            delays.push(0);
            delays.extend(policy.retry_delays_ms.iter().copied());
            let mut attempts = 0u32;
            let mut last_reason = String::new();
            for delay in delays {
                if delay > 0 {
                    sleep(delay);
                }
                attempts += 1;
                match readback_once(
                    cli,
                    &consumed,
                    &account_nickname,
                    &baseline_cids,
                    baseline_count,
                    write_result.receipt_comment_id.as_deref(),
                ) {
                    Ok(ReadbackVerdict::Verified {
                        receipt_comment_id,
                    }) => {
                        let outcome = SubmitOutcome::Verified {
                            log_id: write_result.log_id.clone(),
                            receipt_comment_id: receipt_comment_id
                                .or_else(|| write_result.receipt_comment_id.clone()),
                            attempts,
                        };
                        return Ok(store.finish_submit(id, outcome, crate::douyin_open_cli::now_seconds().max(now))?);
                    }
                    Ok(ReadbackVerdict::Unverified { reason }) => {
                        last_reason = reason;
                    }
                    Err(error) => {
                        last_reason = format!("回读失败：{}", error.message);
                    }
                }
            }
            let outcome = SubmitOutcome::Unverified {
                log_id: write_result.log_id.clone(),
                reason: last_reason,
                attempts,
            };
            Ok(store.finish_submit(id, outcome, crate::douyin_open_cli::now_seconds().max(now))?)
        }
        Err(failure) => {
            let outcome = match failure.kind {
                CommentReplyFailureKind::Definite => SubmitOutcome::Failed {
                    // 保留 CLI 原始业务错误码与 LogID（映射后的展示码只在 message 里），
                    // 审计与终态 submission.errorCode/logId 都能回溯到原始响应。
                    code: failure
                        .error
                        .raw_code
                        .clone()
                        .unwrap_or_else(|| failure.error.code.clone()),
                    message: failure.error.message.clone(),
                    log_id: failure.error.log_id.clone(),
                },
                CommentReplyFailureKind::Uncertain => SubmitOutcome::Unknown {
                    log_id: failure.error.log_id.clone(),
                    message: failure.error.message.clone(),
                },
            };
            Ok(store.finish_submit(id, outcome, now)?)
        }
    }
}

pub fn readback_proposal_with<C: DouyinOpsCli + ?Sized>(
    cli: Option<&C>,
    gate: &PluginGate,
    window_label: &str,
    id: &str,
    store: &ProposalStore,
    now: i64,
) -> Result<ProposalView, DouyinError> {
    if !window_can_confirm(window_label) {
        return Err(non_interactive_strict());
    }
    check_gate(gate)?;
    let Some(cli) = cli else {
        return Err(cli_not_installed());
    };
    let context = store.readback_context(id, now).map_err(DouyinError::from)?;
    let capability = cli.comment_capabilities().unwrap_or_default();
    if !capability.comment_list {
        return Err(DouyinError::new(
            "CLI_COMMENT_UNSUPPORTED",
            CLI_COMMENT_UNSUPPORTED_MESSAGE,
        ));
    }
    let ticket = SubmitTicket {
        id: context.id.clone(),
        account_open_id: context.account_open_id.clone(),
        account_nickname: context.account_nickname.clone(),
        video_id: context.video_id.clone(),
        video_title: String::new(),
        comment_id: context.comment_id.clone(),
        comment_author: context.comment_author.clone(),
        comment_text: context.comment_text.clone(),
        comment_digest: String::new(),
        reply_text: context.reply_text.clone(),
        reply_digest: String::new(),
        created_at: 0,
        expires_at: 0,
        confirmed_at: context.confirmed_at,
    };
    let verdict = readback_once(
        cli,
        &ticket,
        &context.account_nickname,
        &context.baseline_reply_cids,
        context.baseline_match_count,
        context.receipt_comment_id.as_deref(),
    )?;
    Ok(store.record_readback(id, verdict, now)?)
}

// ---------------------------------------------------------------------------
// 审计（只存账号哈希与回复哈希，不落原文、不落 open_id）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub at: i64,
    pub proposal_id: String,
    pub action: String,
    pub state_from: Option<String>,
    pub state_to: String,
    /// 本次事件是否已经尝试执行写命令：blocked/取消/拒绝为 false，
    /// 进入过唯一写出口的终止事件（verified/unverified/unknown/failed）为 true。
    pub send_attempted: bool,
    pub window: String,
    pub source_channel: String,
    pub account_hash: String,
    pub video_id: String,
    pub comment_id: String,
    pub reply_text_sha256: String,
    pub reply_length: usize,
    pub log_id: Option<String>,
    pub receipt_comment_id: Option<String>,
    pub error_code: Option<String>,
    pub readback_verdict: Option<String>,
}

pub fn audit_entry(
    at: i64,
    view: &ProposalView,
    action: &str,
    state_from: Option<&str>,
    window: &str,
    account_open_id: &str,
) -> AuditEntry {
    let submission = view.submission.as_ref();
    AuditEntry {
        at,
        proposal_id: view.id.clone(),
        action: action.to_string(),
        state_from: state_from.map(str::to_string),
        state_to: view.state.as_str().to_string(),
        send_attempted: submission.map(|item| item.send_attempted).unwrap_or(false),
        window: window.to_string(),
        source_channel: view.source_channel.clone(),
        account_hash: hash_account_id(account_open_id),
        video_id: view.video_id.clone(),
        comment_id: view.comment_id.clone(),
        reply_text_sha256: view.reply_digest.clone(),
        reply_length: view.reply_text.chars().count(),
        log_id: submission.and_then(|item| item.log_id.clone()),
        receipt_comment_id: submission.and_then(|item| item.receipt_comment_id.clone()),
        error_code: view
            .error_code
            .clone()
            .or_else(|| submission.and_then(|item| item.error_code.clone())),
        readback_verdict: submission.and_then(|item| item.readback_verdict.clone()),
    }
}

pub fn rejection_audit(
    at: i64,
    proposal_id: &str,
    action: &str,
    window: &str,
    error: &DouyinError,
) -> AuditEntry {
    AuditEntry {
        at,
        proposal_id: proposal_id.to_string(),
        action: action.to_string(),
        state_from: None,
        state_to: "rejected".to_string(),
        send_attempted: false,
        window: window.to_string(),
        source_channel: String::new(),
        account_hash: String::new(),
        video_id: String::new(),
        comment_id: String::new(),
        reply_text_sha256: String::new(),
        reply_length: 0,
        log_id: error.log_id.clone(),
        receipt_comment_id: None,
        error_code: Some(
            error
                .raw_code
                .clone()
                .unwrap_or_else(|| error.code.clone()),
        ),
        readback_verdict: None,
    }
}

/// 针对具体提案的拒绝事件：在通用拒绝字段上补齐真实前态与提案脱敏元数据；
/// 提案已不存在（如重启后旧 ID）时保持其余字段为空，仍写一条 rejected 审计。
fn rejection_entry_for_proposal(
    store: &ProposalStore,
    now: i64,
    proposal_id: &str,
    action: &str,
    state_from: Option<&str>,
    window: &str,
    error: &DouyinError,
) -> AuditEntry {
    let mut entry = rejection_audit(now, proposal_id, action, window, error);
    entry.state_from = state_from.map(str::to_string);
    if proposal_id != "-" {
        if let Ok(view) = store.get(proposal_id, now) {
            let account_open_id = store
                .audit_account_open_id(proposal_id)
                .unwrap_or_default();
            entry.source_channel = view.source_channel;
            entry.account_hash = hash_account_id(&account_open_id);
            entry.video_id = view.video_id;
            entry.comment_id = view.comment_id;
            entry.reply_text_sha256 = view.reply_digest;
            entry.reply_length = view.reply_text.chars().count();
        }
    }
    entry
}

fn write_rejection_audit(
    store: &ProposalStore,
    now: i64,
    proposal_id: &str,
    action: &str,
    state_from: Option<&str>,
    window: &str,
    error: &DouyinError,
) {
    write_audit(&rejection_entry_for_proposal(
        store,
        now,
        proposal_id,
        action,
        state_from,
        window,
        error,
    ));
}

pub fn append_audit_to(path: &Path, entry: &AuditEntry) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if let Ok(metadata) = std::fs::metadata(path) {
        if metadata.len() >= AUDIT_FILE_MAX_BYTES {
            let rotated = path.with_extension("jsonl.1");
            let _ = std::fs::remove_file(&rotated);
            let _ = std::fs::rename(path, rotated);
        }
    }
    use std::io::Write;
    let line = serde_json::to_string(entry).unwrap_or_default();
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    writeln!(file, "{line}")
}

fn audit_log_path() -> PathBuf {
    crate::paths::data_root()
        .join("douyin-open-cli")
        .join("douyin-ops-audit.jsonl")
}

fn write_audit(entry: &AuditEntry) {
    let _ = append_audit_to(&audit_log_path(), entry);
}

// ---------------------------------------------------------------------------
// Tauri 命令层
// ---------------------------------------------------------------------------

fn ops_store() -> &'static ProposalStore {
    static STORE: OnceLock<ProposalStore> = OnceLock::new();
    STORE.get_or_init(ProposalStore::new)
}

fn window_gate(app: &tauri::AppHandle) -> PluginGate {
    let installed = match crate::plugins::list_plugins(app.clone()) {
        Ok(list) => list.plugins.iter().any(|plugin| plugin.id == DOUYIN_OPS_PLUGIN_ID),
        Err(_) => false,
    };
    let disabled = crate::pinned_window::disabled_plugins()
        .iter()
        .any(|id| id == DOUYIN_OPS_PLUGIN_ID);
    PluginGate { installed, disabled }
}

fn locate_ops_cli() -> Option<(CliOps, Option<String>)> {
    let exe = locate_cli().exe?;
    let version = cli_version(&exe);
    Some((CliOps { exe }, version))
}

async fn in_background<T, F>(job: F) -> Result<T, DouyinError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, DouyinError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|error| DouyinError::new("INTERNAL_ERROR", format!("后台线程失败：{error}")))?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProposalCreatedEvent {
    proposal_id: String,
    summary: String,
}

fn emit_created(app: &tauri::AppHandle, view: &ProposalView) {
    use tauri::Emitter;
    let _ = app.emit(
        "douyin-proposal-created",
        ProposalCreatedEvent {
            proposal_id: view.id.clone(),
            summary: format!("{} · @{}", view.video_title, view.comment_author),
        },
    );
}

fn emit_updated(app: &tauri::AppHandle, view: &ProposalView) {
    use tauri::Emitter;
    let _ = app.emit("douyin-proposal-updated", view.clone());
}

fn audit_and_emit(
    app: &tauri::AppHandle,
    store: &ProposalStore,
    view: &ProposalView,
    action: &str,
    state_from: Option<&str>,
    window: &str,
) {
    let account_open_id = store.audit_account_open_id(&view.id).unwrap_or_default();
    write_audit(&audit_entry(
        crate::douyin_open_cli::now_seconds(),
        view,
        action,
        state_from,
        window,
        &account_open_id,
    ));
    emit_updated(app, view);
}

#[tauri::command]
pub async fn douyin_ops_capabilities(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<DouyinOpsCapabilities, DouyinError> {
    let label = window.label().to_string();
    if !window_can_confirm(&label) {
        return Err(non_interactive_strict());
    }
    let gate = window_gate(&app);
    in_background(move || {
        let located = locate_ops_cli();
        let capabilities = match located.as_ref() {
            Some((cli, version)) => evaluate_capabilities(Some(cli), &gate, version.clone()),
            None => evaluate_capabilities::<CliOps>(None, &gate, None),
        };
        Ok(capabilities)
    })
    .await
}

#[tauri::command]
pub async fn douyin_ops_ai_command(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    payload: serde_json::Value,
) -> Result<AiCommandResult, DouyinError> {
    let label = window.label().to_string();
    let action_for_audit = payload
        .get("command")
        .and_then(|command| command.get("action"))
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    if !window_can_ai(&label) {
        let error = non_interactive_strict();
        write_rejection_audit(
            ops_store(),
            crate::douyin_open_cli::now_seconds(),
            "-",
            &format!("ai.{action_for_audit}"),
            None,
            &label,
            &error,
        );
        return Err(error);
    }
    let gate = window_gate(&app);
    let located = locate_ops_cli();
    let store = ops_store();
    let now = crate::douyin_open_cli::now_seconds();
    let label_for_job = label.clone();
    let result = in_background(move || {
        let cli = located.as_ref().map(|(cli, _)| cli);
        handle_ai_command(cli, &gate, &label_for_job, &payload, store, now)
    })
    .await;
    match result {
        Ok(result) => {
            if let Some(view) = &result.proposal {
                let account_open_id = store.audit_account_open_id(&view.id).unwrap_or_default();
                write_audit(&audit_entry(
                    crate::douyin_open_cli::now_seconds(),
                    view,
                    "reply.propose",
                    None,
                    &label,
                    &account_open_id,
                ));
                emit_created(&app, view);
            }
            Ok(result)
        }
        Err(error) => {
            write_rejection_audit(
                store,
                crate::douyin_open_cli::now_seconds(),
                "-",
                &format!("ai.{action_for_audit}"),
                None,
                &label,
                &error,
            );
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn douyin_ops_propose_reply(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    video_id: String,
    comment_id: String,
    text: String,
) -> Result<ProposalView, DouyinError> {
    let label = window.label().to_string();
    let store = ops_store();
    let now = crate::douyin_open_cli::now_seconds();
    if !window_can_confirm(&label) {
        let error = non_interactive_strict();
        write_rejection_audit(store, now, "-", "reply.propose", None, &label, &error);
        return Err(error);
    }
    let gate = window_gate(&app);
    let located = locate_ops_cli();
    let label_for_job = label.clone();
    let result = in_background(move || {
        let cli = located
            .as_ref()
            .map(|(cli, _)| cli)
            .ok_or_else(cli_not_installed)?;
        create_panel_proposal(cli, &gate, &label_for_job, &video_id, &comment_id, &text, store, now)
    })
    .await;
    match result {
        Ok(view) => {
            let account_open_id = store.audit_account_open_id(&view.id).unwrap_or_default();
            write_audit(&audit_entry(
                crate::douyin_open_cli::now_seconds(),
                &view,
                "reply.propose",
                None,
                &label,
                &account_open_id,
            ));
            emit_created(&app, &view);
            Ok(view)
        }
        Err(error) => {
            write_rejection_audit(
                store,
                crate::douyin_open_cli::now_seconds(),
                "-",
                "reply.propose",
                None,
                &label,
                &error,
            );
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn douyin_ops_list_proposals(
    window: tauri::WebviewWindow,
) -> Result<Vec<ProposalView>, DouyinError> {
    let label = window.label();
    if !window_can_confirm(label) {
        return Err(non_interactive_strict());
    }
    let store = ops_store();
    in_background(move || Ok(store.list(crate::douyin_open_cli::now_seconds()))).await
}

#[tauri::command]
pub async fn douyin_ops_get_proposal(
    window: tauri::WebviewWindow,
    proposal_id: String,
) -> Result<ProposalView, DouyinError> {
    let label = window.label();
    if !window_can_confirm(label) {
        return Err(non_interactive_strict());
    }
    let store = ops_store();
    in_background(move || {
        store
            .get(&proposal_id, crate::douyin_open_cli::now_seconds())
            .map_err(DouyinError::from)
    })
    .await
}

#[tauri::command]
pub async fn douyin_ops_confirm_proposal(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    proposal_id: String,
    snapshot_digest: String,
) -> Result<ProposalView, DouyinError> {
    let label = window.label().to_string();
    let store = ops_store();
    let now = crate::douyin_open_cli::now_seconds();
    if !window_can_confirm(&label) {
        let error = non_interactive_strict();
        write_rejection_audit(store, now, &proposal_id, "reply.confirm", None, &label, &error);
        return Err(error);
    }
    let before = store
        .get(&proposal_id, now)
        .ok()
        .map(|view| view.state.as_str().to_string());
    match store.confirm(&proposal_id, &snapshot_digest, &label, now) {
        Ok(view) => {
            audit_and_emit(
                &app,
                store,
                &view,
                "reply.confirm",
                before.as_deref(),
                &label,
            );
            Ok(view)
        }
        Err(error) => {
            let error = DouyinError::from(error);
            write_rejection_audit(
                store,
                crate::douyin_open_cli::now_seconds(),
                &proposal_id,
                "reply.confirm",
                before.as_deref(),
                &label,
                &error,
            );
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn douyin_ops_cancel_proposal(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    proposal_id: String,
) -> Result<ProposalView, DouyinError> {
    let label = window.label().to_string();
    let store = ops_store();
    let now = crate::douyin_open_cli::now_seconds();
    if !window_can_confirm(&label) {
        let error = non_interactive_strict();
        write_rejection_audit(store, now, &proposal_id, "reply.cancel", None, &label, &error);
        return Err(error);
    }
    let before = store
        .get(&proposal_id, now)
        .ok()
        .map(|view| view.state.as_str().to_string());
    match store.cancel(&proposal_id, now) {
        Ok(view) => {
            audit_and_emit(&app, store, &view, "reply.cancel", before.as_deref(), &label);
            Ok(view)
        }
        Err(error) => {
            let error = DouyinError::from(error);
            write_rejection_audit(
                store,
                crate::douyin_open_cli::now_seconds(),
                &proposal_id,
                "reply.cancel",
                before.as_deref(),
                &label,
                &error,
            );
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn douyin_ops_submit_proposal(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    proposal_id: String,
) -> Result<ProposalView, DouyinError> {
    let label = window.label().to_string();
    let store = ops_store();
    let now = crate::douyin_open_cli::now_seconds();
    if !window_can_confirm(&label) {
        let error = non_interactive_strict();
        write_rejection_audit(store, now, &proposal_id, "reply.submit", None, &label, &error);
        return Err(error);
    }
    let gate = window_gate(&app);
    let located = locate_ops_cli();
    let before = store
        .get(&proposal_id, now)
        .ok()
        .map(|view| view.state.as_str().to_string());
    let label_for_job = label.clone();
    let proposal_id_for_job = proposal_id.clone();
    let result = in_background(move || {
        let cli = located.as_ref().map(|(cli, _)| cli);
        submit_proposal_with(
            cli,
            &gate,
            &label_for_job,
            &proposal_id_for_job,
            store,
            now,
            &ReadbackPolicy::default(),
            &|ms| std::thread::sleep(Duration::from_millis(ms)),
        )
    })
    .await;
    match result {
        Ok(view) => {
            audit_and_emit(&app, store, &view, "reply.submit", before.as_deref(), &label);
            Ok(view)
        }
        Err(error) => {
            write_rejection_audit(
                store,
                crate::douyin_open_cli::now_seconds(),
                &proposal_id,
                "reply.submit",
                before.as_deref(),
                &label,
                &error,
            );
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn douyin_ops_readback_proposal(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    proposal_id: String,
) -> Result<ProposalView, DouyinError> {
    let label = window.label().to_string();
    let store = ops_store();
    let now = crate::douyin_open_cli::now_seconds();
    if !window_can_confirm(&label) {
        let error = non_interactive_strict();
        write_rejection_audit(store, now, &proposal_id, "reply.readback", None, &label, &error);
        return Err(error);
    }
    let gate = window_gate(&app);
    let located = locate_ops_cli();
    let before = store
        .get(&proposal_id, now)
        .ok()
        .map(|view| view.state.as_str().to_string());
    let label_for_job = label.clone();
    let proposal_id_for_job = proposal_id.clone();
    let result = in_background(move || {
        let cli = located.as_ref().map(|(cli, _)| cli);
        readback_proposal_with(cli, &gate, &label_for_job, &proposal_id_for_job, store, now)
    })
    .await;
    match result {
        Ok(view) => {
            audit_and_emit(&app, store, &view, "reply.readback", before.as_deref(), &label);
            Ok(view)
        }
        Err(error) => {
            write_rejection_audit(
                store,
                crate::douyin_open_cli::now_seconds(),
                &proposal_id,
                "reply.readback",
                before.as_deref(),
                &label,
                &error,
            );
            Err(error)
        }
    }
}

#[cfg(test)]
#[path = "douyin_ops_commands_tests.rs"]
mod tests;