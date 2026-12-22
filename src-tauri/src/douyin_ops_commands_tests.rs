// T-61 AI 只读指令 + 提案提交编排单测：用 FakeCli 记录每次调用，不启动真实 CLI。

use super::*;
use crate::douyin_open_cli::{interpret_comment_reply_value, DouyinReplyComment, DouyinVideo};
use serde_json::json;
use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const NOW: i64 = 1_800_000_000;

#[derive(Clone)]
struct FakeState {
    capability: DouyinCommentCapability,
    auth: Result<DouyinAuthStatus, DouyinError>,
    profile: Result<DouyinProfile, DouyinError>,
    videos: Result<DouyinVideoList, DouyinError>,
    comments_queue: VecDeque<Result<DouyinCommentPage, DouyinError>>,
    comments_last: Result<DouyinCommentPage, DouyinError>,
    writes: VecDeque<Result<DouyinWriteResult, CommentReplyFailure>>,
}

struct FakeCli {
    state: Mutex<FakeState>,
    write_calls: AtomicUsize,
    write_log: Mutex<Vec<(String, String, String)>>,
    comment_calls: AtomicUsize,
    video_calls: AtomicUsize,
    auth_calls: AtomicUsize,
    capability_calls: AtomicUsize,
    profile_calls: AtomicUsize,
}

fn auth(open_id: &str, logged_in: bool) -> DouyinAuthStatus {
    DouyinAuthStatus {
        logged_in,
        credential_status: if logged_in { "valid" } else { "missing" }.to_string(),
        open_id: if open_id.is_empty() {
            None
        } else {
            Some(open_id.to_string())
        },
        expires_at: None,
        token_expired: false,
        reauthorization_required: false,
        missing_scopes: vec![],
    }
}

fn profile(nickname: &str) -> DouyinProfile {
    DouyinProfile {
        open_id: "open-user-1".to_string(),
        nickname: nickname.to_string(),
        ..DouyinProfile::default()
    }
}

fn video(id: &str, title: &str, create_time: i64, comment_count: i64) -> DouyinVideo {
    DouyinVideo {
        id: id.to_string(),
        title: title.to_string(),
        create_time,
        comment_count,
        share_url: Some(format!("https://example.com/{id}")),
        ..DouyinVideo::default()
    }
}

fn default_videos() -> DouyinVideoList {
    DouyinVideoList {
        videos: vec![
            video("v-old", "旧作品", 100, 2),
            video("v-new", "新作品", 300, 5),
            video("v-mid", "中间作品", 200, 1),
        ],
        has_more: false,
        cursor: None,
        warning: None,
    }
}

fn comment(cid: &str, nickname: &str, text: &str) -> DouyinComment {
    DouyinComment {
        cid: cid.to_string(),
        text: text.to_string(),
        create_time: 100,
        digg_count: 0,
        nickname: nickname.to_string(),
        avatar_url: None,
        reply_id: None,
        reply_count: 0,
        reply_comments: vec![],
    }
}

fn reply(cid: &str, nickname: &str, text: &str) -> DouyinReplyComment {
    DouyinReplyComment {
        cid: cid.to_string(),
        text: text.to_string(),
        create_time: 200,
        nickname: nickname.to_string(),
        user_id: Some("uid-1".to_string()),
    }
}

fn page(comments: Vec<DouyinComment>) -> DouyinCommentPage {
    DouyinCommentPage {
        total: comments.len() as i64,
        has_more: false,
        cursor: None,
        comments,
    }
}

fn default_comments() -> DouyinCommentPage {
    page(vec![
        comment("c-1", "观众A", "拍得真好"),
        comment("c-2", "观众B", "求教程"),
    ])
}

fn write_ok(receipt: Option<&str>, log_id: Option<&str>) -> DouyinWriteResult {
    DouyinWriteResult {
        submitted: true,
        message: "回复已提交。".to_string(),
        log_id: log_id.map(str::to_string),
        receipt_comment_id: receipt.map(str::to_string),
    }
}

fn write_unknown(code: &str, message: &str) -> CommentReplyFailure {
    CommentReplyFailure {
        kind: CommentReplyFailureKind::Uncertain,
        error: DouyinError::new(code, message),
    }
}

fn write_definite(code: &str, message: &str) -> CommentReplyFailure {
    CommentReplyFailure {
        kind: CommentReplyFailureKind::Definite,
        error: DouyinError::new(code, message),
    }
}

impl FakeCli {
    fn new() -> Self {
        let page = default_comments();
        Self {
            state: Mutex::new(FakeState {
                capability: DouyinCommentCapability {
                    comment_list: true,
                    comment_reply: true,
                },
                auth: Ok(auth("open-user-1", true)),
                profile: Ok(profile("测试账号")),
                videos: Ok(default_videos()),
                comments_queue: VecDeque::new(),
                comments_last: Ok(page),
                writes: VecDeque::new(),
            }),
            write_calls: AtomicUsize::new(0),
            write_log: Mutex::new(Vec::new()),
            comment_calls: AtomicUsize::new(0),
            video_calls: AtomicUsize::new(0),
            auth_calls: AtomicUsize::new(0),
            capability_calls: AtomicUsize::new(0),
            profile_calls: AtomicUsize::new(0),
        }
    }

    fn set_comments(&self, page: DouyinCommentPage) {
        let mut state = self.state.lock().unwrap();
        state.comments_last = Ok(page);
        state.comments_queue.clear();
    }

    fn set_comment_sequence(&self, sequence: Vec<Result<DouyinCommentPage, DouyinError>>) {
        let mut state = self.state.lock().unwrap();
        state.comments_queue = sequence.into_iter().collect();
    }

    fn set_auth(&self, status: DouyinAuthStatus) {
        self.state.lock().unwrap().auth = Ok(status);
    }

    fn set_caps(&self, list: bool, reply: bool) {
        self.state.lock().unwrap().capability = DouyinCommentCapability {
            comment_list: list,
            comment_reply: reply,
        };
    }

    fn set_profile(&self, nickname: &str) {
        self.state.lock().unwrap().profile = Ok(profile(nickname));
    }

    fn set_comment_error(&self, error: DouyinError) {
        let mut state = self.state.lock().unwrap();
        state.comments_last = Err(error);
        state.comments_queue.clear();
    }

    fn queue_write(&self, result: Result<DouyinWriteResult, CommentReplyFailure>) {
        self.state.lock().unwrap().writes.push_back(result);
    }

    fn writes(&self) -> usize {
        self.write_calls.load(Ordering::SeqCst)
    }

    fn comments_fetched(&self) -> usize {
        self.comment_calls.load(Ordering::SeqCst)
    }

    fn total_calls(&self) -> usize {
        self.write_calls.load(Ordering::SeqCst)
            + self.comment_calls.load(Ordering::SeqCst)
            + self.video_calls.load(Ordering::SeqCst)
            + self.auth_calls.load(Ordering::SeqCst)
            + self.capability_calls.load(Ordering::SeqCst)
            + self.profile_calls.load(Ordering::SeqCst)
    }

    fn write_data(&self) -> Vec<(String, String, String)> {
        self.write_log.lock().unwrap().clone()
    }
}

impl DouyinOpsCli for FakeCli {
    fn comment_capabilities(&self) -> Result<DouyinCommentCapability, DouyinError> {
        self.capability_calls.fetch_add(1, Ordering::SeqCst);
        Ok(self.state.lock().unwrap().capability)
    }

    fn auth_status(&self) -> Result<DouyinAuthStatus, DouyinError> {
        self.auth_calls.fetch_add(1, Ordering::SeqCst);
        self.state.lock().unwrap().auth.clone()
    }

    fn profile(&self) -> Result<DouyinProfile, DouyinError> {
        self.profile_calls.fetch_add(1, Ordering::SeqCst);
        self.state.lock().unwrap().profile.clone()
    }

    fn videos(&self, _count: u32) -> Result<DouyinVideoList, DouyinError> {
        self.video_calls.fetch_add(1, Ordering::SeqCst);
        self.state.lock().unwrap().videos.clone()
    }

    fn comments(
        &self,
        _video_id: &str,
        _page_size: u32,
        _page_token: Option<&str>,
    ) -> Result<DouyinCommentPage, DouyinError> {
        self.comment_calls.fetch_add(1, Ordering::SeqCst);
        let mut state = self.state.lock().unwrap();
        let next = if let Some(next) = state.comments_queue.pop_front() {
            state.comments_last = next.clone();
            next
        } else {
            state.comments_last.clone()
        };
        next
    }

    fn write_comment_reply(
        &self,
        video_id: &str,
        comment_id: &str,
        text: &str,
    ) -> Result<DouyinWriteResult, CommentReplyFailure> {
        self.write_calls.fetch_add(1, Ordering::SeqCst);
        self.write_log.lock().unwrap().push((
            video_id.to_string(),
            comment_id.to_string(),
            text.to_string(),
        ));
        let mut state = self.state.lock().unwrap();
        state.writes.pop_front().unwrap_or_else(|| {
            Err(write_definite("CLI_FAILED", "测试没有配置写结果"))
        })
    }
}

fn open_gate() -> PluginGate {
    PluginGate {
        installed: true,
        disabled: false,
    }
}

fn envelope(command: Value) -> Value {
    json!({
        "protocol": DOUYIN_OPS_PROTOCOL,
        "ingress": { "source": "pet-chat", "requestId": "req-1" },
        "command": command
    })
}

fn propose_command() -> Value {
    json!({
        "action": "reply.propose",
        "commentAuthor": "观众A",
        "text": "谢谢喜欢"
    })
}

fn run_ai(
    cli: Option<&FakeCli>,
    gate: &PluginGate,
    window: &str,
    payload: &Value,
    store: &ProposalStore,
    now: i64,
) -> Result<AiCommandResult, DouyinError> {
    handle_ai_command(cli, gate, window, payload, store, now)
}

fn propose(cli: &FakeCli, store: &ProposalStore, now: i64) -> ProposalView {
    let result = run_ai(
        Some(cli),
        &open_gate(),
        "main",
        &envelope(propose_command()),
        store,
        now,
    )
    .expect("propose");
    result.proposal.expect("proposal")
}

fn confirm(store: &ProposalStore, view: &ProposalView, now: i64) -> ProposalView {
    store
        .confirm(&view.id, &view.snapshot_digest, "main", now)
        .expect("confirm")
}

fn no_retry() -> ReadbackPolicy {
    ReadbackPolicy {
        retry_delays_ms: vec![],
    }
}

fn submit_with(
    cli: Option<&FakeCli>,
    gate: &PluginGate,
    window: &str,
    store: &ProposalStore,
    id: &str,
    now: i64,
) -> Result<ProposalView, DouyinError> {
    submit_proposal_with(cli, gate, window, id, store, now, &no_retry(), &|_| {})
}

fn submit(cli: Option<&FakeCli>, store: &ProposalStore, id: &str, now: i64) -> Result<ProposalView, DouyinError> {
    submit_with(cli, &open_gate(), "main", store, id, now)
}

// ---------------------------------------------------------------------------
// AI 协议门禁
// ---------------------------------------------------------------------------

#[test]
fn ai_envelope_rejects_wrong_protocol_and_non_interactive_ingress() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();

    let mut bad_protocol = envelope(propose_command());
    bad_protocol["protocol"] = json!("maltese.douyin-ops/9");
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &bad_protocol, &store, NOW)
            .expect_err("protocol")
            .code,
        "UNSUPPORTED_PROTOCOL"
    );
    assert_eq!(cli.total_calls(), 0);
    assert!(store.list(NOW).is_empty());

    let mut bad_source = envelope(propose_command());
    bad_source["ingress"]["source"] = json!("decision");
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &bad_source, &store, NOW)
            .expect_err("source")
            .code,
        "NON_INTERACTIVE_STRICT"
    );

    let mut missing_request = envelope(propose_command());
    missing_request["ingress"]["requestId"] = json!("");
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &missing_request, &store, NOW)
            .expect_err("requestId")
            .code,
        "NON_INTERACTIVE_STRICT"
    );

    let mut bad_request = envelope(propose_command());
    bad_request["ingress"]["requestId"] = json!("req 1 with spaces");
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &bad_request, &store, NOW)
            .expect_err("requestId chars")
            .code,
        "NON_INTERACTIVE_STRICT"
    );

    let payload = envelope(propose_command());
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "plugin", &payload, &store, NOW)
            .expect_err("plugin window")
            .code,
        "NON_INTERACTIVE_STRICT"
    );
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "bubble", &payload, &store, NOW)
            .expect_err("bubble window")
            .code,
        "NON_INTERACTIVE_STRICT"
    );

    let mut extra_top = envelope(propose_command());
    extra_top["confirmed"] = json!(true);
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &extra_top, &store, NOW)
            .expect_err("top extra")
            .code,
        "INVALID_ARGUMENT"
    );

    let mut extra_ingress = envelope(propose_command());
    extra_ingress["ingress"]["confirmed"] = json!(true);
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &extra_ingress, &store, NOW)
            .expect_err("ingress extra")
            .code,
        "INVALID_ARGUMENT"
    );

    assert_eq!(cli.total_calls(), 0);
    assert_eq!(cli.writes(), 0);
    assert!(store.list(NOW).is_empty());
}

#[test]
fn ai_command_rejects_disallowed_actions_and_injected_confirm_fields() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    for action in [
        "reply.confirm",
        "reply.submit",
        "reply.readback",
        "proposal.confirm",
        "proposal.submit",
        "comment.create",
        "comment.reply",
        "comment.delete",
        "reply.delete",
        "video.publish",
        "video.delete",
    ] {
        let payload = envelope(json!({ "action": action, "video": "v-new", "commentId": "c-1", "text": "好" }));
        let error = run_ai(Some(&cli), &open_gate(), "main", &payload, &store, NOW)
            .expect_err("disallowed");
        assert_eq!(error.code, "ACTION_NOT_ALLOWED", "action {action}");
    }

    for injected in [
        json!({ "action": "reply.propose", "commentId": "c-1", "text": "好", "confirmed": true }),
        json!({ "action": "reply.propose", "commentId": "c-1", "text": "好", "autoSubmit": true }),
        json!({ "action": "reply.propose", "commentId": "c-1", "text": "好", "publish": true }),
        json!({ "action": "reply.propose", "commentId": "c-1", "text": "好", "source": "ai" }),
    ] {
        let error = run_ai(Some(&cli), &open_gate(), "main", &envelope(injected), &store, NOW)
            .expect_err("injected");
        assert_eq!(error.code, "INVALID_ARGUMENT");
    }

    let error = run_ai(
        Some(&cli),
        &open_gate(),
        "main",
        &envelope(json!({ "action": "comments.list", "video": "v-new", "confirmed": true })),
        &store,
        NOW,
    )
    .expect_err("comments injected");
    assert_eq!(error.code, "INVALID_ARGUMENT");

    assert_eq!(cli.total_calls(), 0);
    assert_eq!(cli.writes(), 0);
    assert!(store.list(NOW).is_empty());
}

// ---------------------------------------------------------------------------
// 只读指令
// ---------------------------------------------------------------------------

#[test]
fn videos_list_and_comments_list_are_read_only() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let result = run_ai(
        Some(&cli),
        &open_gate(),
        "main",
        &envelope(json!({ "action": "videos.list", "count": 10 })),
        &store,
        NOW,
    )
    .expect("videos");
    assert!(result.ok);
    assert_eq!(result.action, "videos.list");
    assert_eq!(result.status, "ok");
    let videos = result.videos.expect("videos");
    assert_eq!(videos.len(), 3);
    assert_eq!(videos[0].id, "v-old");
    assert_eq!(cli.writes(), 0);
    assert!(store.list(NOW).is_empty());

    let long_text = "评".repeat(250);
    let mut page = page(vec![comment("c-1", "观众A", &long_text)]);
    page.has_more = true;
    page.cursor = Some("cursor-2".to_string());
    cli.set_comments(page);
    let result = run_ai(
        Some(&cli),
        &open_gate(),
        "main",
        &envelope(json!({ "action": "comments.list", "video": "v-new", "pageSize": 20 })),
        &store,
        NOW,
    )
    .expect("comments");
    assert_eq!(result.action, "comments.list");
    assert_eq!(result.status, "ok");
    let comments = result.comments.expect("comments");
    assert_eq!(comments.len(), 1);
    assert_eq!(comments[0].comment_id, "c-1");
    assert_eq!(comments[0].author, "观众A");
    assert_eq!(comments[0].text.chars().count(), 201);
    assert!(comments[0].text.ends_with('…'));
    assert_eq!(result.has_more, Some(true));
    assert_eq!(result.cursor.as_deref(), Some("cursor-2"));
    assert_eq!(cli.writes(), 0);
    assert!(store.list(NOW).is_empty());

    // latest 解析：取 createTime 最大的 v-new。
    let result = run_ai(
        Some(&cli),
        &open_gate(),
        "main",
        &envelope(json!({ "action": "comments.list", "video": "latest" })),
        &store,
        NOW,
    )
    .expect("latest comments");
    assert!(result.message.contains("新作品"));
    assert_eq!(cli.writes(), 0);
}

#[test]
fn ai_commands_require_plugin_gate_and_cli() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let payload = envelope(json!({ "action": "videos.list" }));
    let not_installed = PluginGate {
        installed: false,
        disabled: false,
    };
    assert_eq!(
        run_ai(Some(&cli), &not_installed, "main", &payload, &store, NOW)
            .expect_err("not installed")
            .code,
        "PLUGIN_NOT_INSTALLED"
    );
    let disabled = PluginGate {
        installed: true,
        disabled: true,
    };
    assert_eq!(
        run_ai(Some(&cli), &disabled, "main", &payload, &store, NOW)
            .expect_err("disabled")
            .code,
        "PLUGIN_DISABLED"
    );
    assert_eq!(
        run_ai(None::<&FakeCli>, &open_gate(), "main", &payload, &store, NOW)
            .expect_err("no cli")
            .code,
        "CLI_NOT_INSTALLED"
    );
    assert_eq!(cli.total_calls(), 0);
}

#[test]
fn reply_propose_requires_login_scopes_and_comment_capability() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let payload = envelope(propose_command());

    cli.set_auth(auth("", false));
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &payload, &store, NOW)
            .expect_err("logged out")
            .code,
        "NOT_LOGGED_IN"
    );

    let mut expired = auth("open-user-1", true);
    expired.token_expired = true;
    cli.set_auth(expired);
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &payload, &store, NOW)
            .expect_err("expired")
            .code,
        "AUTH_EXPIRED"
    );

    let mut scoped = auth("open-user-1", true);
    scoped.missing_scopes = vec!["comment".to_string()];
    cli.set_auth(scoped);
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &payload, &store, NOW)
            .expect_err("scopes")
            .code,
        "SCOPE_MISSING"
    );

    cli.set_auth(auth("open-user-1", true));
    cli.set_caps(false, false);
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &payload, &store, NOW)
            .expect_err("capability")
            .code,
        "CLI_COMMENT_UNSUPPORTED"
    );
    cli.set_caps(true, false);
    assert_eq!(
        run_ai(Some(&cli), &open_gate(), "main", &payload, &store, NOW)
            .expect_err("reply capability")
            .code,
        "CLI_COMMENT_UNSUPPORTED"
    );
    assert_eq!(cli.writes(), 0);
    assert!(store.list(NOW).is_empty());
}

#[test]
fn reply_propose_resolves_latest_and_creates_proposal_without_write() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let payload = envelope(json!({
        "action": "reply.propose",
        "commentAuthor": " 观众A ",
        "text": "  谢谢喜欢 \n"
    }));
    let result = run_ai(Some(&cli), &open_gate(), "main", &payload, &store, NOW).expect("propose");
    assert_eq!(result.status, "awaiting_confirmation");
    assert!(result.message.contains("等待"));
    assert!(result.message.contains("没有直接发送"));
    let proposal = result.proposal.as_ref().expect("proposal");
    assert_eq!(proposal.state, crate::douyin_ops_proposals::ProposalState::Proposed);
    assert_eq!(proposal.account_nickname, "测试账号");
    assert_eq!(proposal.video_id, "v-new");
    assert_eq!(proposal.video_title, "新作品");
    assert_eq!(proposal.comment_id, "c-1");
    assert_eq!(proposal.comment_author, "观众A");
    assert_eq!(proposal.comment_text, "拍得真好");
    assert_eq!(proposal.reply_text, "谢谢喜欢");
    assert_eq!(proposal.source_channel, "pet-chat");
    assert_eq!(proposal.source_window, "main");
    assert_eq!(proposal.source_request_id, "req-1");
    let serialized = serde_json::to_string(&result).expect("json");
    assert!(!serialized.contains("open-user-1"));
    assert_eq!(cli.writes(), 0);
    assert_eq!(store.list(NOW).len(), 1);
}

#[test]
fn reply_propose_target_selection_rules() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    cli.set_comments(page(vec![
        comment("c-1", "观众A", "第一条"),
        comment("c-2", "观众A", "第二条"),
        comment("c-3", "观众C", "第三条"),
    ]));
    let run = |command: Value| {
        run_ai(Some(&cli), &open_gate(), "main", &envelope(command), &store, NOW)
    };

    let ambiguous = run(json!({ "action": "reply.propose", "commentAuthor": "观众A", "text": "好" }))
        .expect_err("ambiguous");
    assert_eq!(ambiguous.code, "TARGET_AMBIGUOUS");
    let detail: Value = serde_json::from_str(ambiguous.detail.as_deref().unwrap_or("[]")).unwrap();
    assert_eq!(detail.as_array().unwrap().len(), 3);

    let required = run(json!({ "action": "reply.propose", "text": "好" })).expect_err("required");
    assert_eq!(required.code, "TARGET_REQUIRED");
    assert!(required.detail.as_deref().unwrap_or("").contains("c-1"));

    let missing_author = run(json!({ "action": "reply.propose", "commentAuthor": "不存在", "text": "好" }))
        .expect_err("author missing");
    assert_eq!(missing_author.code, "TARGET_NOT_FOUND");

    let missing_id = run(json!({ "action": "reply.propose", "commentId": "c-404", "text": "好" }))
        .expect_err("id missing");
    assert_eq!(missing_id.code, "TARGET_NOT_FOUND");

    let by_id = run(json!({ "action": "reply.propose", "commentId": "c-2", "text": "好" }))
        .expect("by id");
    assert_eq!(by_id.proposal.expect("proposal").comment_id, "c-2");

    let empty = run(json!({ "action": "reply.propose", "commentId": "c-1", "text": "   " }))
        .expect_err("empty text");
    assert_eq!(empty.code, "INVALID_ARGUMENT");
    let long = run(json!({ "action": "reply.propose", "commentId": "c-1", "text": "长".repeat(501) }))
        .expect_err("long text");
    assert_eq!(long.code, "INVALID_ARGUMENT");
    assert_eq!(cli.writes(), 0);
}

#[test]
fn reply_propose_supports_explicit_video_and_paginated_comments() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let mut first = page(vec![comment("c-1", "观众A", "第一页评论")]);
    first.total = 2;
    first.has_more = true;
    first.cursor = Some("2".to_string());
    let second = page(vec![comment("c-2", "观众B", "第二页评论")]);
    cli.set_comment_sequence(vec![Ok(first), Ok(second)]);

    let result = run_ai(
        Some(&cli),
        &open_gate(),
        "main",
        &envelope(json!({
            "action": "reply.propose",
            "video": "v-old",
            "commentId": "c-2",
            "text": "谢谢支持"
        })),
        &store,
        NOW,
    )
    .expect("propose paginated");
    let proposal = result.proposal.expect("proposal");
    assert_eq!(proposal.video_id, "v-old");
    assert_eq!(proposal.video_title, "旧作品");
    assert_eq!(proposal.comment_id, "c-2");
    assert_eq!(proposal.comment_author, "观众B");
    assert_eq!(cli.comments_fetched(), 2);
    assert_eq!(cli.writes(), 0);
}

// ---------------------------------------------------------------------------
// 面板手动提案
// ---------------------------------------------------------------------------

#[test]
fn panel_propose_uses_same_state_machine_and_window_gate() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = create_panel_proposal(
        &cli,
        &open_gate(),
        "plugin",
        "v-new",
        "c-1",
        "  面板回复  ",
        &store,
        NOW,
    )
    .expect("panel proposal");
    assert_eq!(view.source_channel, "panel");
    assert_eq!(view.source_window, "plugin");
    assert_eq!(view.reply_text, "面板回复");
    assert_eq!(view.video_title, "新作品");
    assert_eq!(view.state, crate::douyin_ops_proposals::ProposalState::Proposed);
    assert_eq!(cli.writes(), 0);

    assert_eq!(
        create_panel_proposal(&cli, &open_gate(), "bubble", "v-new", "c-1", "回复", &store, NOW)
            .expect_err("window")
            .code,
        "NON_INTERACTIVE_STRICT"
    );
    assert_eq!(
        create_panel_proposal(&cli, &open_gate(), "plugin", "v-new", "c-404", "回复", &store, NOW)
            .expect_err("target")
            .code,
        "TARGET_NOT_FOUND"
    );

    let disabled = PluginGate {
        installed: true,
        disabled: true,
    };
    assert_eq!(
        create_panel_proposal(&cli, &disabled, "plugin", "v-new", "c-1", "回复", &store, NOW)
            .expect_err("disabled")
            .code,
        "PLUGIN_DISABLED"
    );
    assert_eq!(cli.writes(), 0);
}

// ---------------------------------------------------------------------------
// 提交状态机与写路径
// ---------------------------------------------------------------------------

#[test]
fn submit_requires_confirmation_and_matching_digest() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);

    let early = submit(Some(&cli), &store, &view.id, NOW + 1).expect_err("not confirmed");
    assert_eq!(early.code, "CONFIRMATION_REQUIRED");
    assert_eq!(cli.writes(), 0);

    let mismatch = store
        .confirm(&view.id, "bad-digest", "main", NOW + 1)
        .expect_err("digest");
    assert_eq!(mismatch.code, "CONFIRMATION_MISMATCH");
    assert_eq!(submit(Some(&cli), &store, &view.id, NOW + 2).expect_err("still not confirmed").code, "CONFIRMATION_REQUIRED");
    assert!(cli.write_data().is_empty());
}

#[test]
fn confirmed_submit_writes_once_and_verifies_with_receipt() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);
    let confirmed = confirm(&store, &view, NOW + 1);
    assert_eq!(confirmed.state, crate::douyin_ops_proposals::ProposalState::Confirmed);

    let precheck = page(vec![comment("c-1", "观众A", "拍得真好")]);
    let mut replied = comment("c-1", "观众A", "拍得真好");
    replied.reply_comments = vec![reply("r-1", "测试账号", "谢谢喜欢")];
    replied.reply_count = 1;
    cli.set_comment_sequence(vec![Ok(precheck), Ok(page(vec![replied]))]);
    cli.queue_write(Ok(write_ok(Some("r-1"), Some("log-1"))));

    let submitted = submit(Some(&cli), &store, &view.id, NOW + 2).expect("submit");
    assert_eq!(
        submitted.state,
        crate::douyin_ops_proposals::ProposalState::SubmittedVerified
    );
    let submission = submitted.submission.as_ref().expect("submission");
    assert!(submission.send_attempted);
    assert_eq!(submission.log_id.as_deref(), Some("log-1"));
    assert_eq!(submission.receipt_comment_id.as_deref(), Some("r-1"));
    assert_eq!(submission.readback_verdict.as_deref(), Some("verified"));
    assert_eq!(submission.readback_attempts, 1);
    assert_eq!(submitted.error_code, None);
    assert_eq!(cli.writes(), 1);
    assert_eq!(
        cli.write_data(),
        vec![("v-new".to_string(), "c-1".to_string(), "谢谢喜欢".to_string())]
    );

    let again = submit(Some(&cli), &store, &view.id, NOW + 3).expect_err("already submitted");
    assert_eq!(again.code, "ALREADY_SUBMITTED");
    assert_eq!(cli.writes(), 1);
}

#[test]
fn submit_without_receipt_uses_baseline_diff_and_ignores_old_matching_reply() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let mut baseline_comment = comment("c-1", "观众A", "拍得真好");
    baseline_comment.reply_comments = vec![reply("old-1", "测试账号", "谢谢喜欢")];
    baseline_comment.reply_count = 1;
    cli.set_comments(page(vec![baseline_comment.clone()]));

    let view = propose(&cli, &store, NOW);
    confirm(&store, &view, NOW + 1);

    let mut after = baseline_comment.clone();
    after.reply_comments.push(reply("new-1", "测试账号", "谢谢喜欢"));
    after.reply_count = 2;
    // 文本实际不同 → 不应被认成新回复。
    let mut after_different_text = baseline_comment.clone();
    after_different_text
        .reply_comments
        .push(reply("new-3", "测试账号", "感谢支持"));
    after_different_text.reply_count = 2;

    // 1) 只有基线旧回复 + 文本不同回复：不算新增 → submitted_unverified。
    cli.set_comment_sequence(vec![
        Ok(page(vec![baseline_comment.clone()])),
        Ok(page(vec![after_different_text])),
    ]);
    cli.queue_write(Ok(write_ok(None, Some("log-2"))));
    let unverified = submit(Some(&cli), &store, &view.id, NOW + 2).expect("submit");
    assert_eq!(
        unverified.state,
        crate::douyin_ops_proposals::ProposalState::SubmittedUnverified
    );
    assert!(unverified
        .error_message
        .as_deref()
        .unwrap_or("")
        .contains("切勿重复发送"));
    assert_eq!(cli.writes(), 1);

    // 2) 另一条提案：基线已有同名同文本旧回复，写入后新增一条同文本回复（无回执）→ 唯一新增即 verified。
    let store2 = ProposalStore::new();
    let cli2 = FakeCli::new();
    cli2.set_comments(page(vec![baseline_comment.clone()]));
    let view2 = propose(&cli2, &store2, NOW);
    confirm(&store2, &view2, NOW + 1);
    cli2.set_comment_sequence(vec![
        Ok(page(vec![baseline_comment.clone()])),
        Ok(page(vec![after])),
    ]);
    cli2.queue_write(Ok(write_ok(None, Some("log-3"))));
    let verified = submit(Some(&cli2), &store2, &view2.id, NOW + 2).expect("submit2");
    assert_eq!(
        verified.state,
        crate::douyin_ops_proposals::ProposalState::SubmittedVerified
    );
    assert_eq!(
        verified
            .submission
            .as_ref()
            .and_then(|item| item.receipt_comment_id.as_deref()),
        Some("new-1")
    );
    assert_eq!(cli2.writes(), 1);
}

#[test]
fn submit_without_reply_details_is_unverified_and_polls_policy_delays() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);
    confirm(&store, &view, NOW + 1);
    // 目标评论 replyComment 明细缺失（只有数字 replyCount），写后也读不到明细。
    let mut opaque = comment("c-1", "观众A", "拍得真好");
    opaque.reply_count = 1;
    cli.set_comments(page(vec![opaque]));
    cli.queue_write(Ok(write_ok(None, Some("log-4"))));

    let sleeps = Cell::new(0u32);
    let policy = ReadbackPolicy {
        retry_delays_ms: vec![10, 20],
    };
    let result = submit_proposal_with(
        Some(&cli),
        &open_gate(),
        "main",
        &view.id,
        &store,
        NOW + 2,
        &policy,
        &|_ms| sleeps.set(sleeps.get() + 1),
    )
    .expect("submit");
    assert_eq!(
        result.state,
        crate::douyin_ops_proposals::ProposalState::SubmittedUnverified
    );
    let submission = result.submission.as_ref().expect("submission");
    assert_eq!(submission.readback_attempts, 3);
    assert_eq!(submission.readback_verdict.as_deref(), Some("unverified"));
    assert_eq!(submission.error_code.as_deref(), Some("READBACK_UNVERIFIED"));
    assert_eq!(sleeps.get(), 2);
    assert_eq!(cli.writes(), 1);
}

#[test]
fn submit_timeout_is_unknown_and_business_error_is_failed() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);
    confirm(&store, &view, NOW + 1);
    cli.set_comments(default_comments());
    cli.queue_write(Err(write_unknown("CLI_TIMEOUT", "抖音 CLI 在限定时间内没有返回")));

    let unknown = submit(Some(&cli), &store, &view.id, NOW + 2).expect("submit");
    assert_eq!(
        unknown.state,
        crate::douyin_ops_proposals::ProposalState::SubmitUnknown
    );
    assert_eq!(unknown.error_code.as_deref(), Some("WRITE_OUTCOME_UNKNOWN"));
    assert!(unknown.error_message.as_deref().unwrap_or("").contains("不要重复发送"));
    assert_eq!(cli.writes(), 1);
    assert_eq!(
        submit(Some(&cli), &store, &view.id, NOW + 3)
            .expect_err("unknown is terminal")
            .code,
        "ALREADY_SUBMITTED"
    );
    assert_eq!(cli.writes(), 1);

    let cli2 = FakeCli::new();
    let store2 = ProposalStore::new();
    let view2 = propose(&cli2, &store2, NOW);
    confirm(&store2, &view2, NOW + 1);
    cli2.set_comments(default_comments());
    cli2.queue_write(Err(write_definite("CLI_FAILED", "频率限制")));
    let failed = submit(Some(&cli2), &store2, &view2.id, NOW + 2).expect("submit2");
    assert_eq!(failed.state, crate::douyin_ops_proposals::ProposalState::Failed);
    assert_eq!(failed.error_message.as_deref(), Some("未发送成功：频率限制"));
    assert_eq!(cli2.writes(), 1);
}

#[test]
fn structured_uncertain_write_errors_become_submit_unknown() {
    let cases: [(&str, Option<&str>); 5] = [
        ("REQUEST_TIMEOUT", Some("log-timeout-1")),
        ("REQUEST_CANCELED", None),
        ("NETWORK_ERROR", Some("log-net-1")),
        ("WRITE_OUTCOME_UNKNOWN", None),
        ("SOME_FUTURE_ERROR_CODE", None),
    ];
    for (raw_code, log_id) in cases {
        let cli = FakeCli::new();
        let store = ProposalStore::new();
        let view = propose(&cli, &store, NOW);
        confirm(&store, &view, NOW + 1);
        cli.set_comments(default_comments());
        let mut error = json!({ "code": raw_code, "message": "network blip" });
        if let Some(id) = log_id {
            error["log_id"] = json!(id);
        }
        let failure = interpret_comment_reply_value(&json!({ "ok": false, "error": error }))
            .expect_err("uncertain failure");
        assert_eq!(failure.kind, CommentReplyFailureKind::Uncertain, "{raw_code}");
        cli.queue_write(Err(failure));

        let unknown = submit(Some(&cli), &store, &view.id, NOW + 2).expect("submit");
        assert_eq!(
            unknown.state,
            crate::douyin_ops_proposals::ProposalState::SubmitUnknown,
            "{raw_code} 必须进入 submit_unknown"
        );
        assert_eq!(
            unknown.error_code.as_deref(),
            Some("WRITE_OUTCOME_UNKNOWN"),
            "{raw_code}"
        );
        assert!(
            unknown.error_message.as_deref().unwrap_or("").contains("不要重复发送"),
            "{raw_code} 文案应提示不要重复发送：{:?}",
            unknown.error_message
        );
        assert!(
            !unknown.error_message.as_deref().unwrap_or("").contains("未发送成功"),
            "{raw_code} 不能提示未发送成功"
        );
        let submission = unknown.submission.as_ref().expect("submission");
        assert!(submission.send_attempted, "{raw_code}");
        assert_eq!(
            submission.error_code.as_deref(),
            Some("WRITE_OUTCOME_UNKNOWN"),
            "{raw_code}"
        );
        assert_eq!(submission.log_id.as_deref(), log_id, "{raw_code}");
        assert_eq!(cli.writes(), 1, "{raw_code} 写调用次数仍为 1");

        // 终态不可重提，不会因为结果未知而自动/手动重发。
        let again = submit(Some(&cli), &store, &view.id, NOW + 3).expect_err("terminal");
        assert_eq!(again.code, "ALREADY_SUBMITTED", "{raw_code}");
        assert_eq!(cli.writes(), 1, "{raw_code}");
    }
}

#[test]
fn failed_submission_keeps_raw_cli_error_code_and_log_id() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);
    confirm(&store, &view, NOW + 1);
    cli.set_comments(default_comments());
    let failure = interpret_comment_reply_value(&json!({
        "ok": false,
        "error": { "code": "AUTH_REQUIRED", "message": "login required", "log_id": "log-auth-77" }
    }))
    .expect_err("definite failure");
    assert_eq!(failure.kind, CommentReplyFailureKind::Definite);
    cli.queue_write(Err(failure));

    let failed = submit(Some(&cli), &store, &view.id, NOW + 2).expect("submit");
    assert_eq!(failed.state, crate::douyin_ops_proposals::ProposalState::Failed);
    assert_eq!(failed.error_code.as_deref(), Some("AUTH_REQUIRED"));
    assert_eq!(
        failed.error_message.as_deref(),
        Some("未发送成功：还没有登录抖音账号，请先扫码登录。")
    );
    let submission = failed.submission.as_ref().expect("submission");
    assert!(submission.send_attempted);
    assert_eq!(submission.error_code.as_deref(), Some("AUTH_REQUIRED"));
    assert_eq!(submission.log_id.as_deref(), Some("log-auth-77"));
    assert_eq!(cli.writes(), 1);

    let audit = audit_entry(
        NOW + 2,
        &failed,
        "reply.submit",
        Some("confirmed"),
        "main",
        "open-user-1",
    );
    assert_eq!(audit.state_from.as_deref(), Some("confirmed"));
    assert_eq!(audit.state_to, "failed");
    assert!(audit.send_attempted);
    assert_eq!(audit.error_code.as_deref(), Some("AUTH_REQUIRED"));
    assert_eq!(audit.log_id.as_deref(), Some("log-auth-77"));
}

#[test]
fn audit_tracks_send_attempted_state_from_and_rejection_events() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);
    let proposed_audit = audit_entry(NOW + 1, &view, "reply.propose", None, "main", "open-user-1");
    assert!(!proposed_audit.send_attempted);

    confirm(&store, &view, NOW + 1);
    // 幂等重复确认：真实前态是 confirmed，而不是写死 proposed。
    let repeated = store
        .confirm(&view.id, &view.snapshot_digest, "main", NOW + 2)
        .expect("idempotent confirm");
    assert_eq!(
        repeated.state,
        crate::douyin_ops_proposals::ProposalState::Confirmed
    );
    let before = store
        .get(&view.id, NOW + 2)
        .ok()
        .map(|item| item.state.as_str().to_string());
    assert_eq!(before.as_deref(), Some("confirmed"));
    let mismatch = store
        .confirm(&view.id, "bad-digest", "main", NOW + 2)
        .expect_err("mismatch");
    assert_eq!(mismatch.code, "CONFIRMATION_MISMATCH");
    let rejection = rejection_entry_for_proposal(
        &store,
        NOW + 2,
        &view.id,
        "reply.confirm",
        before.as_deref(),
        "main",
        &DouyinError::from(mismatch),
    );
    assert_eq!(rejection.action, "reply.confirm");
    assert_eq!(rejection.state_from.as_deref(), Some("confirmed"));
    assert_eq!(rejection.state_to, "rejected");
    assert!(!rejection.send_attempted);
    assert_eq!(rejection.error_code.as_deref(), Some("CONFIRMATION_MISMATCH"));
    assert_eq!(rejection.account_hash.len(), 16);
    assert_eq!(rejection.video_id, "v-new");
    assert_eq!(rejection.comment_id, "c-1");
    assert_eq!(rejection.reply_text_sha256, view.reply_digest);
    assert_eq!(rejection.reply_length, 4);
    let line = serde_json::to_string(&rejection).expect("json");
    assert!(!line.contains("open-user-1"));
    assert!(!line.contains("谢谢喜欢"));

    // blocked：没有尝试发送，sendAttempted=false。
    cli.set_caps(true, false);
    let blocked = submit(Some(&cli), &store, &view.id, NOW + 3).expect("blocked");
    assert_eq!(
        blocked.state,
        crate::douyin_ops_proposals::ProposalState::Blocked
    );
    let blocked_audit = audit_entry(
        NOW + 3,
        &blocked,
        "reply.submit",
        Some("confirmed"),
        "main",
        "open-user-1",
    );
    assert!(!blocked_audit.send_attempted);
    assert_eq!(
        blocked_audit.error_code.as_deref(),
        Some("CLI_COMMENT_UNSUPPORTED")
    );
    assert_eq!(cli.writes(), 0);

    // 取消：审计记录真实前态 proposed。
    let store2 = ProposalStore::new();
    let cli2 = FakeCli::new();
    let view2 = propose(&cli2, &store2, NOW);
    let before_cancel = store2
        .get(&view2.id, NOW + 1)
        .ok()
        .map(|item| item.state.as_str().to_string());
    let cancelled = store2.cancel(&view2.id, NOW + 1).expect("cancel");
    let cancel_audit = audit_entry(
        NOW + 1,
        &cancelled,
        "reply.cancel",
        before_cancel.as_deref(),
        "main",
        "open-user-1",
    );
    assert_eq!(cancel_audit.state_from.as_deref(), Some("proposed"));
    assert_eq!(cancel_audit.state_to, "cancelled");
    assert!(!cancel_audit.send_attempted);

    // 通用拒绝事件：非白名单窗口/AI 注入等也保留 rejected 与 sendAttempted=false。
    let generic = rejection_audit(
        NOW,
        "-",
        "ai.reply.confirm",
        "bubble",
        &DouyinError::new("ACTION_NOT_ALLOWED", "no"),
    );
    assert_eq!(generic.state_to, "rejected");
    assert!(!generic.send_attempted);
    assert_eq!(generic.error_code.as_deref(), Some("ACTION_NOT_ALLOWED"));

    // 不存在的提案也能写拒绝审计，只是脱敏元数据为空。
    let missing = rejection_entry_for_proposal(
        &store,
        NOW + 4,
        "missing-id",
        "reply.submit",
        None,
        "main",
        &DouyinError::new("PROPOSAL_NOT_FOUND", "gone"),
    );
    assert_eq!(missing.state_to, "rejected");
    assert!(!missing.send_attempted);
    assert_eq!(missing.account_hash, "");
}

#[test]
fn submit_precheck_failures_block_without_any_write() {
    struct Case {
        name: &'static str,
        code: &'static str,
        setup: Box<dyn Fn(&FakeCli, &ProposalStore, &ProposalView, i64)>,
    }
    let cases = vec![
        Case {
            name: "plugin disabled",
            code: "PLUGIN_DISABLED",
            setup: Box::new(|_cli, _store, _view, _now| {}),
        },
        Case {
            name: "capability lost",
            code: "CLI_COMMENT_UNSUPPORTED",
            setup: Box::new(|cli, _store, _view, _now| cli.set_caps(true, false)),
        },
        Case {
            name: "account changed",
            code: "ACCOUNT_CHANGED",
            setup: Box::new(|cli, _store, _view, _now| cli.set_auth(auth("open-user-2", true))),
        },
        Case {
            name: "token expired",
            code: "AUTH_EXPIRED",
            setup: Box::new(|cli, _store, _view, _now| {
                let mut status = auth("open-user-1", true);
                status.token_expired = true;
                cli.set_auth(status);
            }),
        },
        Case {
            name: "scope missing",
            code: "SCOPE_MISSING",
            setup: Box::new(|cli, _store, _view, _now| {
                let mut status = auth("open-user-1", true);
                status.missing_scopes = vec!["comment".to_string()];
                cli.set_auth(status);
            }),
        },
        Case {
            name: "target removed",
            code: "TARGET_NOT_FOUND",
            setup: Box::new(|cli, _store, _view, _now| {
                cli.set_comments(page(vec![comment("c-other", "观众A", "拍得真好")]));
            }),
        },
        Case {
            name: "target text changed",
            code: "TARGET_CHANGED",
            setup: Box::new(|cli, _store, _view, _now| {
                cli.set_comments(page(vec![comment("c-1", "观众A", "被编辑过的评论")]));
            }),
        },
        Case {
            name: "target author changed",
            code: "TARGET_CHANGED",
            setup: Box::new(|cli, _store, _view, _now| {
                cli.set_comments(page(vec![comment("c-1", "新作者", "拍得真好")]));
            }),
        },
        Case {
            name: "comments error",
            code: "CLI_FAILED",
            setup: Box::new(|cli, _store, _view, _now| {
                cli.set_comment_error(DouyinError::new("CLI_FAILED", "接口暂时不可用"));
            }),
        },
    ];

    for case in cases {
        let cli = FakeCli::new();
        let store = ProposalStore::new();
        let view = propose(&cli, &store, NOW);
        confirm(&store, &view, NOW + 1);
        cli.set_comments(default_comments());
        (case.setup)(&cli, &store, &view, NOW + 2);
        let gate = if case.name == "plugin disabled" {
            PluginGate {
                installed: true,
                disabled: true,
            }
        } else {
            open_gate()
        };
        let blocked = submit_with(Some(&cli), &gate, "main", &store, &view.id, NOW + 2)
            .unwrap_or_else(|error| panic!("{}: {}", case.name, error.message));
        assert_eq!(
            blocked.state,
            crate::douyin_ops_proposals::ProposalState::Blocked,
            "{}",
            case.name
        );
        assert_eq!(blocked.error_code.as_deref(), Some(case.code), "{}", case.name);
        let submission = blocked.submission.as_ref().expect("submission");
        assert!(!submission.send_attempted, "{}", case.name);
        assert_eq!(submission.readback_verdict.as_deref(), Some("blocked"));
        assert_eq!(cli.writes(), 0, "{}", case.name);
        assert!(cli.write_data().is_empty(), "{}", case.name);
        let retry = submit(Some(&cli), &store, &view.id, NOW + 3).expect_err("blocked terminal");
        assert_eq!(retry.code, "PROPOSAL_STATE_INVALID", "{}", case.name);
        assert_eq!(cli.writes(), 0, "{}", case.name);
    }

    // CLI 不存在：同样 blocked（不发送）。
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);
    confirm(&store, &view, NOW + 1);
    let blocked = submit(None::<&FakeCli>, &store, &view.id, NOW + 2).expect("no cli");
    assert_eq!(
        blocked.state,
        crate::douyin_ops_proposals::ProposalState::Blocked
    );
    assert_eq!(blocked.error_code.as_deref(), Some("CLI_NOT_INSTALLED"));
}

#[test]
fn submit_rejects_non_interactive_window_before_any_side_effect() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);
    confirm(&store, &view, NOW + 1);
    let error = submit_with(Some(&cli), &open_gate(), "bubble", &store, &view.id, NOW + 2)
        .expect_err("window");
    assert_eq!(error.code, "NON_INTERACTIVE_STRICT");
    assert_eq!(cli.writes(), 0);
    assert_eq!(
        store.get(&view.id, NOW + 2).expect("view").state,
        crate::douyin_ops_proposals::ProposalState::Confirmed
    );
}

#[test]
fn concurrent_submit_allows_exactly_one_write() {
    let cli = Arc::new(FakeCli::new());
    let store = Arc::new(ProposalStore::new());
    let view = propose(&cli, &store, NOW);
    confirm(&store, &view, NOW + 1);
    cli.set_comments(default_comments());
    cli.queue_write(Ok(write_ok(None, None)));
    let id = view.id.clone();
    let mut handles = Vec::new();
    for _ in 0..4 {
        let cli = Arc::clone(&cli);
        let store = Arc::clone(&store);
        let id = id.clone();
        handles.push(std::thread::spawn(move || {
            submit(Some(&*cli), &store, &id, NOW + 2)
        }));
    }
    let mut successes = 0;
    let mut errors = Vec::new();
    for handle in handles {
        match handle.join().expect("join") {
            Ok(view) => {
                successes += 1;
                assert_eq!(
                    view.state,
                    crate::douyin_ops_proposals::ProposalState::SubmittedUnverified
                );
            }
            Err(error) => errors.push(error.code),
        }
    }
    assert_eq!(successes, 1);
    assert_eq!(errors.len(), 3);
    assert!(errors
        .iter()
        .all(|code| matches!(code.as_str(), "SUBMIT_IN_PROGRESS" | "ALREADY_SUBMITTED")));
    assert_eq!(cli.writes(), 1);
}

// ---------------------------------------------------------------------------
// 重新回读（绝不再次写）
// ---------------------------------------------------------------------------

#[test]
fn readback_after_submit_never_writes_again_and_upgrades_when_reply_appears() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);
    confirm(&store, &view, NOW + 1);
    cli.set_comments(default_comments());
    cli.queue_write(Ok(write_ok(None, None)));
    let submitted = submit(Some(&cli), &store, &view.id, NOW + 2).expect("submit");
    assert_eq!(
        submitted.state,
        crate::douyin_ops_proposals::ProposalState::SubmittedUnverified
    );
    assert_eq!(cli.writes(), 1);

    let mut target = comment("c-1", "观众A", "拍得真好");
    target.reply_comments = vec![reply("r-9", "测试账号", "谢谢喜欢")];
    target.reply_count = 1;
    cli.set_comments(page(vec![target]));

    let updated = readback_proposal_with(Some(&cli), &open_gate(), "main", &view.id, &store, NOW + 5)
        .expect("readback");
    assert_eq!(
        updated.state,
        crate::douyin_ops_proposals::ProposalState::SubmittedVerified
    );
    assert_eq!(
        updated
            .submission
            .as_ref()
            .and_then(|item| item.receipt_comment_id.as_deref()),
        Some("r-9")
    );
    assert_eq!(cli.writes(), 1);

    // 已经 verified 后再回读失败也不会降级。
    cli.set_comment_error(DouyinError::new("CLI_FAILED", "网络抖动"));
    let error = readback_proposal_with(Some(&cli), &open_gate(), "main", &view.id, &store, NOW + 6)
        .expect_err("readback error");
    assert_eq!(error.code, "CLI_FAILED");
    assert_eq!(
        store.get(&view.id, NOW + 6).expect("view").state,
        crate::douyin_ops_proposals::ProposalState::SubmittedVerified
    );
    assert_eq!(cli.writes(), 1);

    assert_eq!(
        readback_proposal_with(Some(&cli), &open_gate(), "bubble", &view.id, &store, NOW + 7)
            .expect_err("window")
            .code,
        "NON_INTERACTIVE_STRICT"
    );

    // 未提交的提案不能回读。
    let fresh_store = ProposalStore::new();
    let fresh = propose(&FakeCli::new(), &fresh_store, NOW);
    assert_eq!(
        readback_proposal_with(Some(&cli), &open_gate(), "main", &fresh.id, &fresh_store, NOW + 8)
            .expect_err("not submitted")
            .code,
        "PROPOSAL_NOT_SUBMITTED"
    );
}

// ---------------------------------------------------------------------------
// 能力与审计
// ---------------------------------------------------------------------------

#[test]
fn capabilities_matrix_reports_block_reasons() {
    let cli = FakeCli::new();
    let not_installed = PluginGate {
        installed: false,
        disabled: false,
    };
    let caps = evaluate_capabilities(Some(&cli), &not_installed, Some("1.0.12".into()));
    assert_eq!(caps.block_code.as_deref(), Some("PLUGIN_NOT_INSTALLED"));
    assert!(!caps.can_read && !caps.can_submit);

    let disabled = PluginGate {
        installed: true,
        disabled: true,
    };
    let caps = evaluate_capabilities(Some(&cli), &disabled, None);
    assert_eq!(caps.block_code.as_deref(), Some("PLUGIN_DISABLED"));

    let caps = evaluate_capabilities::<FakeCli>(None, &open_gate(), None);
    assert_eq!(caps.block_code.as_deref(), Some("CLI_NOT_INSTALLED"));
    assert!(!caps.cli_installed);

    cli.set_caps(false, false);
    let caps = evaluate_capabilities(Some(&cli), &open_gate(), Some("1.0.12".into()));
    assert!(caps.plugin_enabled && caps.cli_installed && caps.logged_in);
    assert!(caps.can_read);
    assert!(!caps.can_propose && !caps.can_submit);
    assert_eq!(caps.block_code.as_deref(), Some("CLI_COMMENT_UNSUPPORTED"));
    assert_eq!(caps.nickname.as_deref(), Some("测试账号"));

    cli.set_caps(true, true);
    cli.set_auth(auth("", false));
    let caps = evaluate_capabilities(Some(&cli), &open_gate(), None);
    assert_eq!(caps.block_code.as_deref(), Some("NOT_LOGGED_IN"));
    assert!(!caps.can_read);

    cli.set_auth(auth("open-user-1", true));
    let caps = evaluate_capabilities(Some(&cli), &open_gate(), None);
    assert!(caps.can_read && caps.can_propose && caps.can_submit);
    assert_eq!(caps.block_code, None);
    assert_eq!(caps.nickname.as_deref(), Some("测试账号"));
}

#[test]
fn audit_entry_is_redacted_and_appends_jsonl() {
    let cli = FakeCli::new();
    let store = ProposalStore::new();
    let view = propose(&cli, &store, NOW);
    let entry = audit_entry(NOW + 1, &view, "reply.propose", None, "main", "open-user-1");
    assert_eq!(entry.state_to, "proposed");
    assert!(!entry.send_attempted);
    assert_eq!(entry.account_hash.len(), 16);
    assert_eq!(entry.reply_text_sha256, view.reply_digest);
    assert_eq!(entry.reply_length, 4);
    let line = serde_json::to_string(&entry).expect("json");
    assert!(!line.contains("open-user-1"));
    assert!(!line.contains("谢谢喜欢"));
    assert!(line.contains(&view.id));

    let dir = std::env::temp_dir().join(format!("maltese-t61-audit-{}", std::process::id()));
    let path = dir.join("douyin-ops-audit.jsonl");
    let _ = std::fs::remove_dir_all(&dir);
    append_audit_to(&path, &entry).expect("append 1");
    append_audit_to(&path, &entry).expect("append 2");
    let content = std::fs::read_to_string(&path).expect("read audit");
    assert_eq!(content.lines().count(), 2);
    for line in content.lines() {
        let parsed: Value = serde_json::from_str(line).expect("jsonl");
        assert_eq!(parsed["proposalId"], view.id);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn request_id_and_truncate_helpers_match_contract() {
    assert!(valid_request_id("chat-1750000000-ab12cd"));
    assert!(valid_request_id("a:b_c.d-1"));
    assert!(!valid_request_id(""));
    assert!(!valid_request_id("has space"));
    assert!(!valid_request_id("表情😀"));
    assert!(!valid_request_id(&"a".repeat(129)));
    assert_eq!(truncate_chars("短文本", 10), "短文本");
    assert_eq!(truncate_chars("12345", 3), "123…");
}