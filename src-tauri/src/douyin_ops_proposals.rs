// T-61（2.1.1）：抖音回复提案的纯逻辑状态机。
//
// 设计约束（见 F:\temp\maltese-research-t61-20261222\RESEARCH.md）：
// - 状态只能按白名单迁移：proposed → confirmed → submitting → submitted_* / unknown / failed；
//   确认前 recheck 失败走 confirmed → blocked；proposed/confirmed 可取消或过期。
// - 任何低于 confirmed 的状态都不允许触发实发；状态迁移与单次消费在锁内完成。
// - 提案快照（账号、目标评论、回复原文、过期时间）生成 snapshotDigest，确认时逐一比对。
// - 列表/详情视图不暴露账号 open_id；审计只存哈希。
// - 提案只保存在内存：应用重启即失效，旧 ID 一律 PROPOSAL_NOT_FOUND（fail closed）。

use crate::douyin_open_cli::DouyinError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;

pub const DOUYIN_OPS_PROTOCOL: &str = "maltese.douyin-ops/1";
pub const PROPOSAL_TTL_SECONDS: i64 = 600;
pub const CONFIRM_WINDOW_SECONDS: i64 = 120;
pub const MAX_REPLY_CHARS: usize = 500;
pub const MAX_FETCH_PAGES: usize = 3;
pub const MAX_FETCH_COMMENTS: usize = 100;

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProposalError {
    pub code: &'static str,
    pub message: String,
}

impl ProposalError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<ProposalError> for DouyinError {
    fn from(error: ProposalError) -> Self {
        DouyinError::new(error.code, error.message)
    }
}

// ---------------------------------------------------------------------------
// 状态与视图
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProposalState {
    Proposed,
    Confirmed,
    Submitting,
    SubmittedVerified,
    SubmittedUnverified,
    SubmitUnknown,
    Failed,
    Blocked,
    Cancelled,
    Expired,
}

impl ProposalState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Proposed => "proposed",
            Self::Confirmed => "confirmed",
            Self::Submitting => "submitting",
            Self::SubmittedVerified => "submitted_verified",
            Self::SubmittedUnverified => "submitted_unverified",
            Self::SubmitUnknown => "submit_unknown",
            Self::Failed => "failed",
            Self::Blocked => "blocked",
            Self::Cancelled => "cancelled",
            Self::Expired => "expired",
        }
    }

    pub fn is_submitted(self) -> bool {
        matches!(
            self,
            Self::SubmittedVerified | Self::SubmittedUnverified | Self::SubmitUnknown
        )
    }

    pub fn is_terminal(self) -> bool {
        !matches!(self, Self::Proposed | Self::Confirmed | Self::Submitting)
    }

    pub fn can_cancel(self) -> bool {
        matches!(self, Self::Proposed | Self::Confirmed)
    }

    pub fn can_readback(self) -> bool {
        matches!(
            self,
            Self::SubmittedVerified | Self::SubmittedUnverified | Self::SubmitUnknown
        )
    }
}

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProposalSubmissionView {
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub send_attempted: bool,
    pub log_id: Option<String>,
    pub receipt_comment_id: Option<String>,
    pub readback_verdict: Option<String>,
    pub readback_attempts: u32,
    pub checked_at: Option<i64>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProposalView {
    pub id: String,
    pub protocol_version: u32,
    pub operation: String,
    pub account_nickname: String,
    pub video_id: String,
    pub video_title: String,
    pub video_share_url: Option<String>,
    pub comment_id: String,
    pub comment_author: String,
    pub comment_text: String,
    pub comment_digest: String,
    pub reply_text: String,
    pub reply_digest: String,
    pub snapshot_digest: String,
    pub source_channel: String,
    pub source_window: String,
    pub source_request_id: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub confirmed_at: Option<i64>,
    pub confirmed_by_window: Option<String>,
    pub confirm_expires_at: Option<i64>,
    pub state: ProposalState,
    pub submission: Option<ProposalSubmissionView>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct SubmissionState {
    started_at: Option<i64>,
    finished_at: Option<i64>,
    send_attempted: bool,
    log_id: Option<String>,
    receipt_comment_id: Option<String>,
    readback_verdict: Option<String>,
    readback_attempts: u32,
    checked_at: Option<i64>,
    error_code: Option<String>,
    error_message: Option<String>,
    baseline_reply_cids: Vec<String>,
    baseline_match_count: usize,
}

#[derive(Debug, Clone)]
struct StoredProposal {
    id: String,
    protocol_version: u32,
    account_open_id: String,
    account_nickname: String,
    video_id: String,
    video_title: String,
    video_share_url: Option<String>,
    comment_id: String,
    comment_author: String,
    comment_text: String,
    comment_digest: String,
    reply_text: String,
    reply_digest: String,
    snapshot_digest: String,
    source_channel: String,
    source_window: String,
    source_request_id: String,
    created_at: i64,
    expires_at: i64,
    confirmed_at: Option<i64>,
    confirmed_by_window: Option<String>,
    state: ProposalState,
    submission: Option<SubmissionState>,
    error_code: Option<String>,
    error_message: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ProposalDraft {
    pub account_open_id: String,
    pub account_nickname: String,
    pub video_id: String,
    pub video_title: String,
    pub video_share_url: Option<String>,
    pub comment_id: String,
    pub comment_author: String,
    pub comment_text: String,
    pub reply_text: String,
    pub source_channel: String,
    pub source_window: String,
    pub source_request_id: String,
}

/// 状态机在消费 confirmed 时交给提交层的不可变快照；调用方无法改写。
#[derive(Debug, Clone)]
pub struct SubmitTicket {
    pub id: String,
    pub account_open_id: String,
    pub account_nickname: String,
    pub video_id: String,
    pub video_title: String,
    pub comment_id: String,
    pub comment_author: String,
    pub comment_text: String,
    pub comment_digest: String,
    pub reply_text: String,
    pub reply_digest: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub confirmed_at: i64,
}

/// 重新回读需要的已提交上下文（只含比对所需字段）。
#[derive(Debug, Clone)]
pub struct ReadbackContext {
    pub id: String,
    pub account_open_id: String,
    pub account_nickname: String,
    pub video_id: String,
    pub comment_id: String,
    pub comment_author: String,
    pub comment_text: String,
    pub reply_text: String,
    pub state: ProposalState,
    pub confirmed_at: i64,
    pub baseline_reply_cids: Vec<String>,
    pub baseline_match_count: usize,
    pub receipt_comment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubmitOutcome {
    Verified {
        log_id: Option<String>,
        receipt_comment_id: Option<String>,
        attempts: u32,
    },
    Unverified {
        log_id: Option<String>,
        reason: String,
        attempts: u32,
    },
    Unknown {
        log_id: Option<String>,
        message: String,
    },
    Failed {
        code: String,
        message: String,
        log_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadbackVerdict {
    Verified { receipt_comment_id: Option<String> },
    Unverified { reason: String },
}

// ---------------------------------------------------------------------------
// 摘要与文本归一化
// ---------------------------------------------------------------------------

pub fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// 审计用账号哈希：只保留 sha256 前 16 位十六进制，用于跨提案关联。
pub fn hash_account_id(open_id: &str) -> String {
    sha256_hex(open_id.trim()).chars().take(16).collect()
}

fn is_punctuation(ch: char) -> bool {
    ch.is_ascii_punctuation()
        || matches!(
            ch,
            '，' | '。'
                | '！'
                | '？'
                | '；'
                | '：'
                | '、'
                | '“'
                | '”'
                | '‘'
                | '’'
                | '（'
                | '）'
                | '【'
                | '】'
                | '《'
                | '》'
                | '…'
                | '—'
                | '～'
                | '·'
                | '「'
                | '」'
                | '『'
                | '』'
        )
}

/// 回读比对用的文本规范化：去掉空白与中英文标点，英文统一小写；不做模糊匹配。
pub fn normalize_match_text(text: &str) -> String {
    text.chars()
        .filter(|ch| !ch.is_whitespace() && !is_punctuation(*ch))
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

pub fn text_digest(text: &str) -> String {
    sha256_hex(text.trim())
}

fn compute_snapshot_digest(
    account_open_id: &str,
    video_id: &str,
    comment_id: &str,
    comment_digest: &str,
    reply_digest: &str,
    created_at: i64,
    expires_at: i64,
) -> String {
    #[derive(Serialize)]
    struct Canonical<'a> {
        v: u32,
        account: &'a str,
        video: &'a str,
        comment: &'a str,
        comment_digest: &'a str,
        reply_digest: &'a str,
        created_at: i64,
        expires_at: i64,
    }
    let canonical = Canonical {
        v: 1,
        account: account_open_id,
        video: video_id,
        comment: comment_id,
        comment_digest,
        reply_digest,
        created_at,
        expires_at,
    };
    sha256_hex(&serde_json::to_string(&canonical).unwrap_or_default())
}

// ---------------------------------------------------------------------------
// 提案 ID
// ---------------------------------------------------------------------------

fn random_bytes_16() -> [u8; 16] {
    #[cfg(windows)]
    {
        use windows::Win32::Security::Cryptography::{
            BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        };
        let mut buffer = [0u8; 16];
        let status = unsafe { BCryptGenRandom(None, &mut buffer, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
        if status.0 == 0 {
            return buffer;
        }
    }
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let mut out = [0u8; 16];
    for chunk in 0..2 {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u128(nanos);
        hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
        hasher.write_u64(chunk as u64);
        out[chunk * 8..chunk * 8 + 8].copy_from_slice(&hasher.finish().to_le_bytes());
    }
    out
}

pub fn generate_proposal_id() -> String {
    let mut id = String::from("dyp_");
    for byte in random_bytes_16() {
        id.push_str(&format!("{byte:02x}"));
    }
    id
}

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct ProposalStore {
    proposals: Mutex<HashMap<String, StoredProposal>>,
}

fn build_view(proposal: &StoredProposal) -> ProposalView {
    ProposalView {
        id: proposal.id.clone(),
        protocol_version: proposal.protocol_version,
        operation: "reply_comment".to_string(),
        account_nickname: proposal.account_nickname.clone(),
        video_id: proposal.video_id.clone(),
        video_title: proposal.video_title.clone(),
        video_share_url: proposal.video_share_url.clone(),
        comment_id: proposal.comment_id.clone(),
        comment_author: proposal.comment_author.clone(),
        comment_text: proposal.comment_text.clone(),
        comment_digest: proposal.comment_digest.clone(),
        reply_text: proposal.reply_text.clone(),
        reply_digest: proposal.reply_digest.clone(),
        snapshot_digest: proposal.snapshot_digest.clone(),
        source_channel: proposal.source_channel.clone(),
        source_window: proposal.source_window.clone(),
        source_request_id: proposal.source_request_id.clone(),
        created_at: proposal.created_at,
        expires_at: proposal.expires_at,
        confirmed_at: proposal.confirmed_at,
        confirmed_by_window: proposal.confirmed_by_window.clone(),
        confirm_expires_at: proposal
            .confirmed_at
            .map(|at| at + CONFIRM_WINDOW_SECONDS),
        state: proposal.state,
        submission: proposal.submission.as_ref().map(|submission| {
            ProposalSubmissionView {
                started_at: submission.started_at,
                finished_at: submission.finished_at,
                send_attempted: submission.send_attempted,
                log_id: submission.log_id.clone(),
                receipt_comment_id: submission.receipt_comment_id.clone(),
                readback_verdict: submission.readback_verdict.clone(),
                readback_attempts: submission.readback_attempts,
                checked_at: submission.checked_at,
                error_code: submission.error_code.clone(),
                error_message: submission.error_message.clone(),
            }
        }),
        error_code: proposal.error_code.clone(),
        error_message: proposal.error_message.clone(),
    }
}

impl ProposalStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, StoredProposal>> {
        self.proposals
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn expire_locked(map: &mut HashMap<String, StoredProposal>, now: i64) {
        for proposal in map.values_mut() {
            match proposal.state {
                ProposalState::Proposed if now >= proposal.expires_at => {
                    proposal.state = ProposalState::Expired;
                    proposal.error_code = Some("PROPOSAL_EXPIRED".to_string());
                    proposal.error_message = Some("提案已过期，请重新生成。".to_string());
                }
                ProposalState::Confirmed => {
                    let confirm_deadline = proposal
                        .confirmed_at
                        .map(|at| at + CONFIRM_WINDOW_SECONDS)
                        .unwrap_or(proposal.expires_at);
                    if now >= proposal.expires_at {
                        proposal.state = ProposalState::Expired;
                        proposal.error_code = Some("PROPOSAL_EXPIRED".to_string());
                        proposal.error_message = Some("提案已过期，请重新生成。".to_string());
                    } else if now >= confirm_deadline {
                        proposal.state = ProposalState::Expired;
                        proposal.error_code = Some("CONFIRM_WINDOW_EXPIRED".to_string());
                        proposal.error_message =
                            Some("确认已超过 120 秒有效期，请重新生成提案。".to_string());
                    }
                }
                _ => {}
            }
        }
    }

    pub fn expire_due(&self, now: i64) {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
    }

    pub fn propose(&self, draft: ProposalDraft, now: i64) -> Result<ProposalView, ProposalError> {
        self.propose_with_id(draft, now, generate_proposal_id())
    }

    pub fn propose_with_id(
        &self,
        mut draft: ProposalDraft,
        now: i64,
        id: String,
    ) -> Result<ProposalView, ProposalError> {
        draft.reply_text = draft.reply_text.trim().to_string();
        if draft.reply_text.is_empty() {
            return Err(ProposalError::new(
                "INVALID_ARGUMENT",
                "回复内容不能为空。",
            ));
        }
        if draft.reply_text.chars().count() > MAX_REPLY_CHARS {
            return Err(ProposalError::new(
                "INVALID_ARGUMENT",
                "回复内容超过 500 字，请精简后再发送。",
            ));
        }
        if draft.account_open_id.trim().is_empty() {
            return Err(ProposalError::new(
                "NOT_LOGGED_IN",
                "还没有登录抖音账号，请先扫码登录。",
            ));
        }
        if draft.video_id.trim().is_empty() || draft.comment_id.trim().is_empty() {
            return Err(ProposalError::new(
                "INVALID_ARGUMENT",
                "缺少要回复的作品或评论 ID。",
            ));
        }
        if draft.comment_author.trim().is_empty() {
            return Err(ProposalError::new(
                "INVALID_ARGUMENT",
                "目标评论缺少作者信息。",
            ));
        }
        if id.trim().is_empty() {
            return Err(ProposalError::new("INVALID_ARGUMENT", "提案 ID 不能为空。"));
        }

        let mut map = self.lock();
        Self::expire_locked(&mut map, now);

        // 同一 (账号, 作品, 评论) 的并发提案处理：
        // - 旧提案仍是 proposed：取消旧的，新建提案（明确提示被替换）；
        // - 旧提案已 confirmed / submitting：拒绝新建，先消费或取消旧提案。
        let same_target: Vec<(String, ProposalState)> = map
            .iter()
            .filter(|(_, item)| {
                item.account_open_id == draft.account_open_id
                    && item.video_id == draft.video_id
                    && item.comment_id == draft.comment_id
            })
            .map(|(key, item)| (key.clone(), item.state))
            .collect();
        for (key, state) in &same_target {
            match state {
                ProposalState::Confirmed | ProposalState::Submitting => {
                    return Err(ProposalError::new(
                        "ACTIVE_PROPOSAL_EXISTS",
                        "该评论已有一条待确认/发送中的提案，请先处理或取消旧提案。",
                    ));
                }
                _ => {}
            }
        }
        for (key, state) in &same_target {
            if *state == ProposalState::Proposed {
                if let Some(old) = map.get_mut(key) {
                    old.state = ProposalState::Cancelled;
                    old.error_code = Some("SUPERSEDED".to_string());
                    old.error_message = Some("已被新的回复提案替换。".to_string());
                }
            }
        }
        if map.contains_key(&id) {
            return Err(ProposalError::new(
                "INVALID_ARGUMENT",
                "提案 ID 冲突，请重试。",
            ));
        }

        let comment_digest = text_digest(&draft.comment_text);
        let reply_digest = text_digest(&draft.reply_text);
        let expires_at = now + PROPOSAL_TTL_SECONDS;
        let snapshot_digest = compute_snapshot_digest(
            &draft.account_open_id,
            &draft.video_id,
            &draft.comment_id,
            &comment_digest,
            &reply_digest,
            now,
            expires_at,
        );
        let stored = StoredProposal {
            id: id.clone(),
            protocol_version: 1,
            account_open_id: draft.account_open_id.trim().to_string(),
            account_nickname: draft.account_nickname.trim().to_string(),
            video_id: draft.video_id.trim().to_string(),
            video_title: draft.video_title.trim().to_string(),
            video_share_url: draft.video_share_url.filter(|url| !url.trim().is_empty()),
            comment_id: draft.comment_id.trim().to_string(),
            comment_author: draft.comment_author.trim().to_string(),
            comment_text: draft.comment_text.trim().to_string(),
            comment_digest,
            reply_text: draft.reply_text,
            reply_digest,
            snapshot_digest,
            source_channel: draft.source_channel,
            source_window: draft.source_window,
            source_request_id: draft.source_request_id,
            created_at: now,
            expires_at,
            confirmed_at: None,
            confirmed_by_window: None,
            state: ProposalState::Proposed,
            submission: None,
            error_code: None,
            error_message: None,
        };
        let view = build_view(&stored);
        map.insert(id, stored);
        Ok(view)
    }

    pub fn get(&self, id: &str, now: i64) -> Result<ProposalView, ProposalError> {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
        map.get(id)
            .map(build_view)
            .ok_or_else(|| ProposalError::new("PROPOSAL_NOT_FOUND", "提案不存在或已失效，请重新生成。"))
    }

    pub fn list(&self, now: i64) -> Vec<ProposalView> {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
        let mut views: Vec<ProposalView> = map.values().map(build_view).collect();
        views.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        views.truncate(50);
        views
    }

    fn lock_proposal<'a>(
        map: &'a mut HashMap<String, StoredProposal>,
        id: &str,
    ) -> Result<&'a mut StoredProposal, ProposalError> {
        map.get_mut(id).ok_or_else(|| {
            ProposalError::new("PROPOSAL_NOT_FOUND", "提案不存在或已失效，请重新生成。")
        })
    }

    pub fn confirm(
        &self,
        id: &str,
        snapshot_digest: &str,
        window: &str,
        now: i64,
    ) -> Result<ProposalView, ProposalError> {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
        let proposal = Self::lock_proposal(&mut map, id)?;
        match proposal.state {
            ProposalState::Proposed => {}
            ProposalState::Confirmed => {
                if proposal.snapshot_digest == snapshot_digest {
                    return Ok(build_view(proposal));
                }
                return Err(ProposalError::new(
                    "CONFIRMATION_MISMATCH",
                    "提案快照已变化，请重新核对后再确认。",
                ));
            }
            ProposalState::Expired => {
                return Err(ProposalError::new(
                    "PROPOSAL_EXPIRED",
                    proposal
                        .error_message
                        .clone()
                        .unwrap_or_else(|| "提案已过期，请重新生成。".to_string()),
                ));
            }
            _ => {
                return Err(ProposalError::new(
                    "CONFIRMATION_NOT_ALLOWED",
                    "当前状态不能再次确认。",
                ));
            }
        }
        if proposal.snapshot_digest != snapshot_digest {
            return Err(ProposalError::new(
                "CONFIRMATION_MISMATCH",
                "提案快照与当前内容不一致，请重新核对。",
            ));
        }
        if now >= proposal.expires_at {
            proposal.state = ProposalState::Expired;
            proposal.error_code = Some("PROPOSAL_EXPIRED".to_string());
            proposal.error_message = Some("提案已过期，请重新生成。".to_string());
            return Err(ProposalError::new(
                "PROPOSAL_EXPIRED",
                "提案已过期，请重新生成。",
            ));
        }
        proposal.state = ProposalState::Confirmed;
        proposal.confirmed_at = Some(now);
        proposal.confirmed_by_window = Some(window.to_string());
        Ok(build_view(proposal))
    }

    fn check_submittable(proposal: &StoredProposal, now: i64) -> Result<(), ProposalError> {
        match proposal.state {
            ProposalState::Confirmed => {
                let confirmed_at = proposal.confirmed_at.unwrap_or(proposal.created_at);
                if now >= proposal.expires_at {
                    return Err(ProposalError::new(
                        "PROPOSAL_EXPIRED",
                        "提案已过期，请重新生成。",
                    ));
                }
                if now >= confirmed_at + CONFIRM_WINDOW_SECONDS {
                    return Err(ProposalError::new(
                        "CONFIRM_WINDOW_EXPIRED",
                        "确认已超过 120 秒有效期，请重新生成提案。",
                    ));
                }
                Ok(())
            }
            ProposalState::Proposed => Err(ProposalError::new(
                "CONFIRMATION_REQUIRED",
                "这条回复还没有经过人工确认，未发送。",
            )),
            ProposalState::Submitting => Err(ProposalError::new(
                "SUBMIT_IN_PROGRESS",
                "提案正在提交中，请勿重复提交。",
            )),
            ProposalState::SubmittedVerified
            | ProposalState::SubmittedUnverified
            | ProposalState::SubmitUnknown => Err(ProposalError::new(
                "ALREADY_SUBMITTED",
                "该提案已经提交过，不能再次发送。",
            )),
            ProposalState::Expired => {
                let code = match proposal.error_code.as_deref() {
                    Some("CONFIRM_WINDOW_EXPIRED") => "CONFIRM_WINDOW_EXPIRED",
                    _ => "PROPOSAL_EXPIRED",
                };
                Err(ProposalError::new(
                    code,
                    proposal
                        .error_message
                        .clone()
                        .unwrap_or_else(|| "提案已过期，请重新生成。".to_string()),
                ))
            }
            ProposalState::Cancelled => Err(ProposalError::new(
                "PROPOSAL_CANCELLED",
                "提案已取消，不能发送。",
            )),
            ProposalState::Blocked | ProposalState::Failed => Err(ProposalError::new(
                "PROPOSAL_STATE_INVALID",
                "提案已被拦截或发送失败，不能再次发送；请重新生成提案。",
            )),
        }
    }

    /// 提交第 1 步：只校验状态与时效，不消费确认。
    pub fn validate_for_submit(&self, id: &str, now: i64) -> Result<ProposalView, ProposalError> {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
        let proposal = Self::lock_proposal(&mut map, id)?;
        Self::check_submittable(proposal, now)?;
        Ok(build_view(proposal))
    }

    fn ticket_from(proposal: &StoredProposal, now: i64) -> SubmitTicket {
        SubmitTicket {
            id: proposal.id.clone(),
            account_open_id: proposal.account_open_id.clone(),
            account_nickname: proposal.account_nickname.clone(),
            video_id: proposal.video_id.clone(),
            video_title: proposal.video_title.clone(),
            comment_id: proposal.comment_id.clone(),
            comment_author: proposal.comment_author.clone(),
            comment_text: proposal.comment_text.clone(),
            comment_digest: proposal.comment_digest.clone(),
            reply_text: proposal.reply_text.clone(),
            reply_digest: proposal.reply_digest.clone(),
            created_at: proposal.created_at,
            expires_at: proposal.expires_at,
            confirmed_at: proposal.confirmed_at.unwrap_or(now),
        }
    }

    /// 提交前只读检查：拿到不可变快照，但不消费 confirmed。
    pub fn inspect_for_submit(&self, id: &str, now: i64) -> Result<SubmitTicket, ProposalError> {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
        let proposal = Self::lock_proposal(&mut map, id)?;
        Self::check_submittable(proposal, now)?;
        Ok(Self::ticket_from(proposal, now))
    }

    /// 提交第 7 步：原子消费 confirmed → submitting；并发时只有一个调用能成功。
    pub fn consume_for_submit(&self, id: &str, now: i64) -> Result<SubmitTicket, ProposalError> {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
        let proposal = Self::lock_proposal(&mut map, id)?;
        Self::check_submittable(proposal, now)?;
        let ticket = Self::ticket_from(proposal, now);
        proposal.state = ProposalState::Submitting;
        proposal.submission = Some(SubmissionState {
            started_at: Some(now),
            send_attempted: false,
            readback_verdict: Some("pending".to_string()),
            ..SubmissionState::default()
        });
        proposal.error_code = None;
        proposal.error_message = None;
        Ok(ticket)
    }

    /// 提交前 recheck 失败：confirmed → blocked（未发送，sendAttempted=false）。
    /// 如果并发下状态已经被别的请求推进，不覆盖现有状态，直接返回当前视图。
    pub fn mark_blocked(
        &self,
        id: &str,
        code: &str,
        message: impl Into<String>,
        now: i64,
    ) -> Result<ProposalView, ProposalError> {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
        let proposal = Self::lock_proposal(&mut map, id)?;
        if proposal.state != ProposalState::Confirmed {
            return Ok(build_view(proposal));
        }
        let message = message.into();
        proposal.state = ProposalState::Blocked;
        proposal.error_code = Some(code.to_string());
        proposal.error_message = Some(message.clone());
        let submission = proposal.submission.get_or_insert_with(SubmissionState::default);
        submission.finished_at = Some(now);
        submission.send_attempted = false;
        submission.readback_verdict = Some("blocked".to_string());
        submission.error_code = Some(code.to_string());
        submission.error_message = Some(message);
        Ok(build_view(proposal))
    }

    pub fn set_submit_baseline(
        &self,
        id: &str,
        baseline_reply_cids: Vec<String>,
        baseline_match_count: usize,
    ) -> Result<(), ProposalError> {
        let mut map = self.lock();
        let proposal = Self::lock_proposal(&mut map, id)?;
        if proposal.state != ProposalState::Submitting {
            return Err(ProposalError::new(
                "PROPOSAL_STATE_INVALID",
                "提案不在提交中状态。",
            ));
        }
        let submission = proposal.submission.get_or_insert_with(SubmissionState::default);
        submission.baseline_reply_cids = baseline_reply_cids;
        submission.baseline_match_count = baseline_match_count;
        Ok(())
    }

    /// 写操作结束后落最终状态；只有 submitting 能进入终态。
    pub fn finish_submit(
        &self,
        id: &str,
        outcome: SubmitOutcome,
        now: i64,
    ) -> Result<ProposalView, ProposalError> {
        let mut map = self.lock();
        let proposal = Self::lock_proposal(&mut map, id)?;
        if proposal.state != ProposalState::Submitting {
            return Ok(build_view(proposal));
        }
        let submission = proposal.submission.get_or_insert_with(SubmissionState::default);
        submission.send_attempted = true;
        submission.finished_at = Some(now);
        submission.checked_at = Some(now);
        match outcome {
            SubmitOutcome::Verified {
                log_id,
                receipt_comment_id,
                attempts,
            } => {
                proposal.state = ProposalState::SubmittedVerified;
                submission.log_id = log_id;
                submission.receipt_comment_id = receipt_comment_id;
                submission.readback_verdict = Some("verified".to_string());
                submission.readback_attempts = attempts.max(1);
                submission.error_code = None;
                submission.error_message = None;
                proposal.error_code = None;
                proposal.error_message = None;
            }
            SubmitOutcome::Unverified {
                log_id,
                reason,
                attempts,
            } => {
                proposal.state = ProposalState::SubmittedUnverified;
                submission.log_id = log_id;
                submission.readback_verdict = Some("unverified".to_string());
                submission.readback_attempts = attempts.max(1);
                submission.error_code = Some("READBACK_UNVERIFIED".to_string());
                submission.error_message = Some(reason.clone());
                proposal.error_code = Some("READBACK_UNVERIFIED".to_string());
                proposal.error_message = Some(
                    "回复已提交，但暂时无法回读确认；请先到抖音查看，切勿重复发送。".to_string(),
                );
            }
            SubmitOutcome::Unknown { log_id, message } => {
                proposal.state = ProposalState::SubmitUnknown;
                submission.log_id = log_id;
                submission.readback_verdict = Some("unknown".to_string());
                submission.error_code = Some("WRITE_OUTCOME_UNKNOWN".to_string());
                submission.error_message = Some(message.clone());
                proposal.error_code = Some("WRITE_OUTCOME_UNKNOWN".to_string());
                proposal.error_message = Some(
                    "提交结果未知（超时或响应异常）；请先到抖音确认，不要重复发送。".to_string(),
                );
            }
            SubmitOutcome::Failed {
                code,
                message,
                log_id,
            } => {
                proposal.state = ProposalState::Failed;
                submission.log_id = log_id;
                submission.readback_verdict = Some("failed".to_string());
                submission.error_code = Some(code.clone());
                submission.error_message = Some(message.clone());
                proposal.error_code = Some(code);
                proposal.error_message = Some(format!("未发送成功：{message}"));
            }
        }
        Ok(build_view(proposal))
    }

    /// 仅供审计做哈希：返回提案绑定的账号 open_id，不得序列化进任何视图。
    pub fn audit_account_open_id(&self, id: &str) -> Option<String> {
        let map = self.lock();
        map.get(id).map(|proposal| proposal.account_open_id.clone())
    }

    pub fn cancel(&self, id: &str, now: i64) -> Result<ProposalView, ProposalError> {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
        let proposal = Self::lock_proposal(&mut map, id)?;
        match proposal.state {
            ProposalState::Proposed | ProposalState::Confirmed => {
                proposal.state = ProposalState::Cancelled;
                proposal.error_code = Some("PROPOSAL_CANCELLED".to_string());
                proposal.error_message = Some("提案已取消，不会发送。".to_string());
                Ok(build_view(proposal))
            }
            ProposalState::Submitting => Err(ProposalError::new(
                "SUBMIT_IN_PROGRESS",
                "提案正在提交中，不能取消。",
            )),
            _ => Err(ProposalError::new(
                "PROPOSAL_STATE_INVALID",
                "当前状态不能取消。",
            )),
        }
    }

    pub fn readback_context(&self, id: &str, now: i64) -> Result<ReadbackContext, ProposalError> {
        let mut map = self.lock();
        Self::expire_locked(&mut map, now);
        let proposal = Self::lock_proposal(&mut map, id)?;
        if proposal.state == ProposalState::Submitting {
            return Err(ProposalError::new(
                "SUBMIT_IN_PROGRESS",
                "提案正在提交中，请稍后再回读。",
            ));
        }
        if !proposal.state.can_readback() {
            return Err(ProposalError::new(
                "PROPOSAL_NOT_SUBMITTED",
                "只有已提交的提案才能重新回读。",
            ));
        }
        let submission = proposal.submission.clone().unwrap_or_default();
        Ok(ReadbackContext {
            id: proposal.id.clone(),
            account_open_id: proposal.account_open_id.clone(),
            account_nickname: proposal.account_nickname.clone(),
            video_id: proposal.video_id.clone(),
            comment_id: proposal.comment_id.clone(),
            comment_author: proposal.comment_author.clone(),
            comment_text: proposal.comment_text.clone(),
            reply_text: proposal.reply_text.clone(),
            state: proposal.state,
            confirmed_at: proposal.confirmed_at.unwrap_or(proposal.created_at),
            baseline_reply_cids: submission.baseline_reply_cids,
            baseline_match_count: submission.baseline_match_count,
            receipt_comment_id: submission.receipt_comment_id,
        })
    }

    /// 用户在提交后点「重新回读」：只更新回读结果，绝不再次写。
    /// 回读发现的唯一新回复可以把 submitted_unverified / submit_unknown 升级为
    /// submitted_verified；回读失败不会把已确认的状态降级。
    pub fn record_readback(
        &self,
        id: &str,
        verdict: ReadbackVerdict,
        now: i64,
    ) -> Result<ProposalView, ProposalError> {
        let mut map = self.lock();
        let proposal = Self::lock_proposal(&mut map, id)?;
        if !proposal.state.can_readback() {
            return Err(ProposalError::new(
                "PROPOSAL_NOT_SUBMITTED",
                "只有已提交的提案才能重新回读。",
            ));
        }
        let submission = proposal.submission.get_or_insert_with(SubmissionState::default);
        submission.readback_attempts = submission.readback_attempts.saturating_add(1);
        submission.checked_at = Some(now);
        match verdict {
            ReadbackVerdict::Verified {
                receipt_comment_id,
            } => {
                proposal.state = ProposalState::SubmittedVerified;
                submission.readback_verdict = Some("verified".to_string());
                if let Some(receipt) = receipt_comment_id {
                    submission.receipt_comment_id = Some(receipt);
                }
                submission.error_code = None;
                submission.error_message = None;
                proposal.error_code = None;
                proposal.error_message = None;
            }
            ReadbackVerdict::Unverified { reason } => {
                submission.readback_verdict = Some("unverified".to_string());
                submission.error_code = Some("READBACK_UNVERIFIED".to_string());
                submission.error_message = Some(reason.clone());
                if proposal.state == ProposalState::SubmittedUnverified {
                    proposal.error_code = Some("READBACK_UNVERIFIED".to_string());
                    proposal.error_message = Some(
                        "回复已提交，但仍无法回读确认；请先到抖音查看，切勿重复发送。".to_string(),
                    );
                } else if proposal.state == ProposalState::SubmitUnknown {
                    submission.error_message = Some(reason);
                }
            }
        }
        Ok(build_view(proposal))
    }
}

#[cfg(test)]
#[path = "douyin_ops_proposals_tests.rs"]
mod tests;