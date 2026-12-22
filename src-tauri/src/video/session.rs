//! 会话编排：状态机、采集 tick、翻页调度、整理与投递入队。
//!
//! 纯逻辑部分（状态迁移、条目合并）可单测；运行部分通过 CDP 驱动专用浏览器，
//! CDP 不可用时降级到前台窗口标题（弱通道，只作主题线索）。

use super::adapter::{adapter_for, PlatformAdapter};
use super::accounts::{AccountStore, AgentAccount};
use super::browser::{self, BrowserInstance};
use super::cdp::{port_alive, shutdown_browser, CdpSession, EVALUATE_TIMEOUT};
use super::channel::ChannelManager;
use super::comment::generate_quality_comment;
use super::CommentReport;
use super::config::{
    apply_patch, patch_grants_live_comment, validate_config, VideoCommentModelConfig,
    VideoConfig, VideoConfigPatch,
};
use super::delivery::can_deliver;
use super::digest::build_digest;
use super::extract::{is_video_page, normalize_value, PageFacts, PageKind};
use super::guard::Guard;
use super::interest::score;
use super::model::*;
use super::profile::learn_from_session;
use super::queue::{
    fallback_candidate_pages, is_safe_fallback_url, is_safe_navigation_url, parse_candidates,
    url_matches_video_id_strict, video_id_from_url, CandidateQueue, FailureOutcome, PageProbe,
    QueuedCandidate, REFILL_THRESHOLD,
};
use super::store::StoreHandle;
use super::{VideoError, VideoResult};
use serde::{Deserialize, Serialize};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

mod login;
use login::LoginGate;

pub const FIRST_ACTION_DELAY_SECONDS: u64 = 6;
pub const SNAPSHOT_THROTTLE_MS: u64 = 500;
pub const MAX_ITEMS_HARD_CAP: usize = 500;
pub const SAMPLE_BURST_WINDOW_SECONDS: u64 = 60;
pub const SAMPLE_BURST_LIMIT: usize = 30;
pub const SAMPLE_BURST_KEEP: usize = 10;
const MAX_CDP_FAILURES: u32 = 3;
const MAX_RECONNECT_FAILURES: u32 = 3;
const COMMENT_TOTAL_DEADLINE: Duration = Duration::from_secs(120);
/// T-62：评论提案确认气泡有效期（60s），超时未确认按过期取消，绝不提交。
const COMMENT_PROPOSAL_TTL_MS: u64 = 60_000;
static SESSION_SEQ: AtomicU64 = AtomicU64::new(0);

fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// 提案确认结果（用户显式 approve/decline）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProposalDecision {
    Approve,
    Decline,
}

/// T-62：用户确认命令的返回，前端只据此同步气泡状态；未确认绝不触发提交。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalDecisionResult {
    pub accepted: bool,
    pub reason: Option<String>,
}

struct PendingCommentProposal {
    proposal_id: String,
    run_id: u64,
    session_id: String,
    expires_at_ms: u64,
    sender: Option<tokio::sync::oneshot::Sender<ProposalDecision>>,
}

/// 专用浏览器实例的现状（面板高级设置里展示，便于判断「会不会复用上次的浏览器」）。
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserStatus {
    pub pid: Option<u32>,
    pub port: Option<u16>,
    pub profile_dir: String,
    pub marker_present: bool,
    pub marker_pid_alive: bool,
    pub cdp_ready: bool,
    /// owned / external / fresh，和 browser::reuse_decision 一致。
    pub reuse: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSnapshot {
    pub session_id: String,
    pub provider: String,
    pub account_id: Option<String>,
    /// 只来自本轮平台探针。None 表示当前没有有效探测结果。
    #[serde(default)]
    pub logged_in: Option<bool>,
    pub auto_comment: bool,
    pub phase: Phase,
    pub running: bool,
    pub interval_seconds: u64,
    pub max_minutes: u64,
    pub steps: u64,
    pub item_count: u32,
    pub strong_count: u32,
    pub filtered_count: u32,
    /// 当前自动评论是否只生成不发送。
    pub comment_dry_run: bool,
    /// 本轮已产生的评论数（含预演）。
    pub comment_count: u32,
    /// 其中仅预演的条数。
    pub comment_dry_run_count: u32,
    /// 最近一条评论（无头/无 UI 场景也能在面板看到）。
    pub last_comment_text: String,
    pub last_comment_dry_run: bool,
    pub last_comment_verified: bool,
    pub last_comment_at: u64,
    /// 小红书登录态（unknown/false/true）。
    pub xhs_login_known: bool,
    pub xhs_login_ok: bool,
    pub xhs_login_name: String,
    pub started_at: Option<u64>,
    pub ended_at: Option<u64>,
    pub last_action_at: Option<u64>,
    pub current_url: String,
    pub waiting_for_browser: bool,
    pub foreground_title: String,
    pub foreground_process: String,
    pub channel: ChannelState,
    pub pending_count: u32,
    pub persist_failed: bool,
    pub degraded: bool,
    pub error_code: Option<String>,
    pub error: Option<String>,
}

impl Default for VideoSnapshot {
    fn default() -> Self {
        Self {
            session_id: String::new(),
            provider: "bilibili".to_string(),
            account_id: None,
            logged_in: None,
            auto_comment: false,
            xhs_login_known: false,
            xhs_login_ok: false,
            xhs_login_name: String::new(),
            phase: Phase::Idle,
            running: false,
            interval_seconds: 45,
            max_minutes: 30,
            steps: 0,
            item_count: 0,
            strong_count: 0,
            filtered_count: 0,
            comment_dry_run: true,
            comment_count: 0,
            comment_dry_run_count: 0,
            last_comment_text: String::new(),
            last_comment_dry_run: false,
            last_comment_verified: false,
            last_comment_at: 0,
            started_at: None,
            ended_at: None,
            last_action_at: None,
            current_url: String::new(),
            waiting_for_browser: false,
            foreground_title: String::new(),
            foreground_process: String::new(),
            channel: ChannelState::default(),
            pending_count: 0,
            persist_failed: false,
            degraded: false,
            error_code: None,
            error: None,
        }
    }
}

fn allowed_transition(current: Phase, next: Phase) -> bool {
    use Phase::*;
    matches!(
        (current, next),
        (Idle, Preparing)
            | (Preparing, AwaitingLogin)
            | (Preparing, Collecting)
            | (Preparing, Interrupted)
            | (Preparing, Blocked)
            | (Preparing, Stopped)
            | (Preparing, Idle)
            | (AwaitingLogin, Collecting)
            | (AwaitingLogin, Interrupted)
            | (AwaitingLogin, Blocked)
            | (AwaitingLogin, Stopped)
            | (Collecting, AwaitingLogin)
            | (Collecting, UserTakeover)
            | (Collecting, Digesting)
            | (Collecting, Interrupted)
            | (Collecting, Blocked)
            | (Collecting, Stopped)
            | (UserTakeover, Collecting)
            | (UserTakeover, AwaitingLogin)
            | (UserTakeover, Interrupted)
            | (UserTakeover, Blocked)
            | (UserTakeover, Digesting)
            | (UserTakeover, Stopped)
            | (Digesting, Ended)
            | (Ended, Idle)
            | (Interrupted, Idle)
            | (Blocked, Idle)
            | (Stopped, Idle)
    )
}

#[derive(Default)]
pub struct TransitionResult {
    pub applied: bool,
    pub diagnostics: u32,
}

/// 非法迁移一律忽略并记诊断，防止「停止 + 到点」重复整理。
pub fn try_transition(current: &mut Phase, next: Phase, diagnostics: &mut u32) -> bool {
    if allowed_transition(*current, next) {
        *current = next;
        true
    } else {
        *diagnostics = diagnostics.saturating_add(1);
        false
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MergeOutcome {
    New,
    Updated,
    Filtered,
    Ignored,
}

fn upsert_signal(item: &mut ContentItem, kind: SignalKind, at: u64) {
    if item.signals.iter().any(|signal| signal.kind == kind) {
        return;
    }
    item.signals
        .push(InterestSignal::new(kind, item.source_confidence.max(0.1), at));
}

/// 合并一次采集：同 `itemKey` 只保留一个条目，进度回退 >5 秒记为拖动。
pub fn merge_facts(items: &mut Vec<ContentItem>, facts: &PageFacts, now: u64) -> MergeOutcome {
    if facts.filtered {
        return MergeOutcome::Filtered;
    }
    // N1 第二道：已经有 canonicalUrl 但不是具体视频页（例如站点首页）→ 丢弃。
    if let Some(url) = facts.canonical_url.as_deref() {
        if !is_video_page(url, facts.platform) {
            return MergeOutcome::Filtered;
        }
    }
    if let Some(item) = items.iter_mut().find(|item| item.item_key == facts.item_key) {
        let previous_position = item.position_seconds;
        let advanced = facts.position_seconds.saturating_sub(previous_position);
        if facts.playing && facts.visible {
            if advanced > 5 {
                upsert_signal(item, SignalKind::SeekBack, now);
            } else {
                item.watched_seconds = item.watched_seconds.saturating_add(advanced);
            }
        }
        item.position_seconds = facts.position_seconds;
        item.duration_seconds = facts.duration_seconds.or(item.duration_seconds);
        item.title = facts.title.clone();
        if !facts.description.is_empty() {
            item.description = facts.description.clone();
        }
        item.author = facts.author.clone();
        item.tags = facts.tags.clone();
        item.canonical_url = facts.canonical_url.clone();
        item.detail_kind = facts.detail_kind;
        item.source_confidence = facts.confidence;
        item.last_seen_at = now;
        item.visits = item.visits.saturating_add(1);
        if facts.liked {
            upsert_signal(item, SignalKind::Like, now);
        }
        if facts.favorited {
            upsert_signal(item, SignalKind::Favorite, now);
        }
        if facts.coin_or_share {
            upsert_signal(item, SignalKind::CoinShare, now);
        }
        if facts.comment_seconds >= 10 {
            upsert_signal(item, SignalKind::CommentArea, now);
        }
        if facts.author_clicked {
            upsert_signal(item, SignalKind::AuthorClick, now);
        }
        if facts.seek_back {
            upsert_signal(item, SignalKind::SeekBack, now);
        }
        if item.visits >= 2 && item.watched_seconds >= 60 {
            upsert_signal(item, SignalKind::Rewatch, now);
        }
        return MergeOutcome::Updated;
    }

    if items.len() >= MAX_ITEMS_HARD_CAP {
        return MergeOutcome::Ignored;
    }

    let mut item = ContentItem {
        item_key: facts.item_key.clone(),
        cluster_key: facts.cluster_key.clone(),
        platform: Some(facts.platform),
        title: facts.title.clone(),
        description: facts.description.clone(),
        author: facts.author.clone(),
        duration_seconds: facts.duration_seconds,
        watched_seconds: 0,
        position_seconds: facts.position_seconds,
        completion_percent: facts.completion_percent(),
        tags: facts.tags.clone(),
        canonical_url: facts.canonical_url.clone(),
        image_urls: facts.image_urls.clone(),
        note_type: facts.note_type,
        detail_kind: facts.detail_kind,
        like_count: facts.like_count,
        collect_count: facts.collect_count,
        published_at: facts.published_at,
        xsec_token: None,
        cover_url: facts.cover_url.clone(),
        source_confidence: facts.confidence,
        filtered: false,
        filter_reason: None,
        signals: Vec::new(),
        verdict: None,
        visits: 1,
        first_seen_at: now,
        last_seen_at: now,
    };
    if facts.liked {
        upsert_signal(&mut item, SignalKind::Like, now);
    }
    if facts.favorited {
        upsert_signal(&mut item, SignalKind::Favorite, now);
    }
    if facts.coin_or_share {
        upsert_signal(&mut item, SignalKind::CoinShare, now);
    }
    if facts.comment_seconds >= 10 {
        upsert_signal(&mut item, SignalKind::CommentArea, now);
    }
    if facts.author_clicked {
        upsert_signal(&mut item, SignalKind::AuthorClick, now);
    }
    if facts.seek_back {
        upsert_signal(&mut item, SignalKind::SeekBack, now);
    }
    items.push(item);
    MergeOutcome::New
}

fn new_session_id(platform: Platform) -> String {
    let date = {
        let now = now_seconds();
        let days = now / 86_400;
        let z = days as i64 + 719_468;
        let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
        let year = yoe + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let day = doy - (153 * mp + 2) / 5 + 1;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        format!("{year:04}{month:02}{day:02}")
    };
    let seq = SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
    let random = (now_seconds()
        ^ ((std::process::id() as u64) << 17)
        ^ seq.wrapping_mul(0x9e37_79b9_7f4a_7c15))
        & 0xff_ffff;
    let prefix = match platform {
        Platform::Bilibili => "bili",
        Platform::Douyin => "douyin",
        Platform::Xiaohongshu => "xhs",
    };
    format!("{prefix}-{date}-{random:06x}")
}

struct RuntimeState {
    run_id: u64,
    finalized: bool,
    session_id: String,
    phase: Phase,
    platform: Platform,
    provider: String,
    account_id: Option<String>,
    profile_dir: std::path::PathBuf,
    active_target_id: String,
    live_comment_authorized: bool,
    live_comment_revoked: bool,
    logged_in: Option<bool>,
    /// 本轮启动时从聊天设置传入的模型配置，只保存在内存。
    comment_model: Option<VideoCommentModelConfig>,
    interval_seconds: u64,
    max_minutes: u64,
    sample_interval_seconds: u64,
    started_at: u64,
    ended_at: Option<u64>,
    stop_reason: Option<StopReason>,
    steps: u64,
    items: Vec<ContentItem>,
    filtered_count: u32,
    comment_count: u32,
    comment_dry_run_count: u32,
    last_comment_text: String,
    last_comment_dry_run: bool,
    last_comment_verified: bool,
    last_comment_at: u64,
    current_url: String,
    waiting_for_browser: bool,
    foreground_title: String,
    foreground_process: String,
    channel: ChannelState,
    pending_count: u32,
    persist_failed: bool,
    degraded: bool,
    error_code: Option<String>,
    error_message: Option<String>,
    last_action_at: Option<u64>,
    diagnostics: u32,
    /// 当前专用浏览器实例的 CDP 端口（0 表示还没起来），评论等一次性操作要用。
    cdp_port: u16,
    /// 本轮评论记录（历史详情用）。
    comments: Vec<SessionComment>,
    /// 最近一次评论失败提示的原因与时间（同类原因 60s 内不重复弹气泡）。
    last_comment_notice_reason: String,
    last_comment_notice_at: u64,
    /// 小红书登录态探针结果（面板展示 + 草稿填充前置检查）。
    xhs_login_known: bool,
    xhs_login_ok: bool,
    xhs_login_name: String,
    /// 稳定性改造：本轮导航轮次、失败 URL 数、成功采集轮次、已采到的不同视频 id。
    round_index: u64,
    failed_urls: u32,
    collected_rounds: u32,
    collected_ids: std::collections::HashSet<String>,
}

impl Default for RuntimeState {
    fn default() -> Self {
        Self {
            run_id: 0,
            finalized: false,
            session_id: String::new(),
            phase: Phase::Idle,
            platform: Platform::Bilibili,
            provider: "bilibili".to_string(),
            account_id: None,
            profile_dir: std::path::PathBuf::new(),
            active_target_id: String::new(),
            live_comment_authorized: false,
            live_comment_revoked: false,
            logged_in: None,
            comment_model: None,
            interval_seconds: 45,
            max_minutes: 30,
            sample_interval_seconds: 2,
            started_at: 0,
            ended_at: None,
            stop_reason: None,
            steps: 0,
            items: Vec::new(),
            filtered_count: 0,
            comment_count: 0,
            comment_dry_run_count: 0,
            last_comment_text: String::new(),
            last_comment_dry_run: false,
            last_comment_verified: false,
            last_comment_at: 0,
            current_url: String::new(),
            waiting_for_browser: false,
            foreground_title: String::new(),
            foreground_process: String::new(),
            channel: ChannelState::default(),
            pending_count: 0,
            persist_failed: false,
            degraded: false,
            error_code: None,
            error_message: None,
            last_action_at: None,
            diagnostics: 0,
            cdp_port: 0,
            comments: Vec::new(),
            last_comment_notice_reason: String::new(),
            last_comment_notice_at: 0,
            xhs_login_known: false,
            xhs_login_ok: false,
            xhs_login_name: String::new(),
            round_index: 0,
            failed_urls: 0,
            collected_rounds: 0,
            collected_ids: std::collections::HashSet::new(),
        }
    }
}

struct OwnedBrowser {
    run_id: u64,
    instance: BrowserInstance,
}

pub struct SessionEngine {
    store: StoreHandle,
    accounts: Mutex<AccountStore>,
    state: Mutex<RuntimeState>,
    config: Mutex<VideoConfig>,
    channel: Mutex<ChannelManager>,
    guard: Mutex<Guard>,
    browser: Mutex<Option<OwnedBrowser>>,
    comment_task: Mutex<Option<(u64, tauri::async_runtime::JoinHandle<()>)>>,
    /// T-62：同一时间只允许 1 条等待用户确认的评论提案。
    pending_proposal: Mutex<Option<PendingCommentProposal>>,
    proposal_seq: AtomicU64,
    comment_exec_lock: tokio::sync::Mutex<()>,
    stop_notify: Arc<tokio::sync::Notify>,
    stop: AtomicBool,
    run_id: AtomicU64,
}

static ENGINE: OnceLock<Arc<SessionEngine>> = OnceLock::new();

pub(crate) fn data_root(app: &AppHandle) -> std::path::PathBuf {
    crate::paths::data_root().join("video")
}

pub fn engine(app: &AppHandle) -> Arc<SessionEngine> {
    ENGINE
        .get_or_init(|| {
            let store = StoreHandle::new(data_root(app));
            // 进程异常退出（崩溃/被重启）时，磁盘上会留下 endedAt=null 的会话：
            // 启动时补成 crash + 补算摘要，保证历史不会一直空白。
            recover_interrupted_sessions(&store);
            Arc::new(SessionEngine {
                store,
                accounts: Mutex::new(AccountStore::load(&data_root(app))),
                state: Mutex::new(RuntimeState::default()),
                config: Mutex::new(VideoConfig::default()),
                channel: Mutex::new(ChannelManager::new()),
                guard: Mutex::new(Guard::default_guard()),
                browser: Mutex::new(None),
                comment_task: Mutex::new(None),
                pending_proposal: Mutex::new(None),
                proposal_seq: AtomicU64::new(0),
                comment_exec_lock: tokio::sync::Mutex::new(()),
                stop_notify: Arc::new(tokio::sync::Notify::new()),
                stop: AtomicBool::new(false),
                run_id: AtomicU64::new(0),
            })
        })
        .clone()
}

fn lock_state(state: &Mutex<RuntimeState>) -> std::sync::MutexGuard<'_, RuntimeState> {
    match state.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}



/// 一条视频页停留过程的结局。
enum DwellOutcome {
    /// 页面被带回非视频页（首页/推荐流），需要立刻换下一条。
    TargetLost,
    /// 用户停止或被新会话顶掉。
    Aborted,
    /// 停够了或视频播完；带上最后一次页面事实（可能为空）。
    Finished(Option<PageFacts>),
}

/// 页面探针：URL / 标题 / video 元素 / og:title。
const PAGE_PROBE_JS: &str = r#"
(() => {
  const meta = (name) => (document.querySelector(`meta[property="${name}"]`)?.content || '').trim();
  return {
    href: location.href,
    title: document.title || '',
    hasVideo: !!document.querySelector('video'),
    ogTitle: meta('og:title'),
  };
})()
"#;

enum XhsMediaState {
    /// 图片候选已经稳定（不保证字段一定非空，抽取结果再看）。
    Ready,
    /// 没有可用图片，带上可诊断原因。
    NoImages(&'static str),
}

impl XhsMediaState {
    fn reason(&self) -> &'static str {
        match self {
            XhsMediaState::Ready => "lazy-not-loaded",
            XhsMediaState::NoImages(reason) => reason,
        }
    }
}

/// 触发小红书图片懒加载：页面滚到底再回顶 + 画廊逐张 scrollIntoView。
const XHS_PRIME_JS: &str = r#"
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  window.scrollTo(0, document.body.scrollHeight);
  await sleep(220);
  window.scrollTo(0, 0);
  await sleep(220);
  const nodes = Array.from(document.querySelectorAll('.note-slider img, .swiper-slide img, .media-container img, #noteContainer img, img[data-src], img[src*="xhscdn"]'));
  for (const node of nodes.slice(0, 20)) {
    try { node.scrollIntoView({ block: 'center' }); } catch (e) {}
    await sleep(180);
  }
  window.scrollTo(0, 0);
  return nodes.length;
})()
"#;

/// 图片候选签名：src / data-src / srcset 第一项，按去 query 的路径去重。
const XHS_IMAGE_SIG_JS: &str = r#"
(function () {
  const resolve = (image) => {
    const src = image.currentSrc || image.src || '';
    const data = image.getAttribute('data-src') || '';
    const srcset = image.getAttribute('srcset') || '';
    const first = ((srcset.split(',')[0] || '').trim().split(/s+/)[0] || '');
    const url = [src, data, first].find((value) => /^https?:/.test(value) && !/^(data|blob):/.test(value)) || '';
    return url;
  };
  const nodes = Array.from(document.querySelectorAll('.note-slider img, .swiper-slide img, .media-container img, #noteContainer img, .note-content img, img[data-src], img[src*="xhscdn"]'));
  const keys = new Set();
  const urls = [];
  for (const node of nodes) {
    const url = resolve(node);
    if (!url) continue;
    if (/(avatar|emoji|icon|feeds\/|comment|static|fe-platform|guide|logo|sprite|watermark|placeholder)/i.test(url)) continue;
    const key = url.split('?')[0].split('#')[0];
    if (keys.has(key)) continue;
    keys.add(key);
    urls.push(url);
    if (urls.length >= 18) break;
  }
  return JSON.stringify({ total: nodes.length, urls: urls });
})()
"#;

/// 小红书导航后先等图片懒加载稳定（最多 6s，连续 2 次 300ms 相同即稳定）。
async fn prime_xhs_media(cdp: &mut CdpSession) -> XhsMediaState {
    let _ = cdp
        .evaluate(XHS_PRIME_JS, Duration::from_secs(12))
        .await;
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut last = String::new();
    let mut stable = 0u32;
    let mut total = 0usize;
    let mut urls: Vec<String> = Vec::new();
    loop {
        let signature = cdp
            .evaluate(XHS_IMAGE_SIG_JS, EVALUATE_TIMEOUT)
            .await
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_default();
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&signature) {
            total = parsed.get("total").and_then(|value| value.as_u64()).unwrap_or(0) as usize;
            urls = parsed
                .get("urls")
                .and_then(|value| value.as_array())
                .map(|list| {
                    list.iter()
                        .filter_map(|item| item.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
        }
        if signature == last && !signature.is_empty() {
            stable = stable.saturating_add(1);
            if stable >= 2 {
                break;
            }
        } else {
            stable = 0;
            last = signature;
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    if !urls.is_empty() {
        XhsMediaState::Ready
    } else if total == 0 {
        XhsMediaState::NoImages("selector-empty")
    } else {
        XhsMediaState::NoImages("placeholder-only")
    }
}

/// navigate 后等待「页面关键信息就绪」的最长时间与轮询间隔。
const PAGE_READY_WAIT_SECONDS: u64 = 8;
const PAGE_READY_POLL_MS: u64 = 350;

pub async fn probe_page(cdp: &mut CdpSession) -> Option<PageProbe> {
    let value = cdp.evaluate(PAGE_PROBE_JS, EVALUATE_TIMEOUT).await.ok()?;
    serde_json::from_value(value).ok()
}

/// 轮询等页面就绪：URL 命中该 bvid + 标题不是站点标题 + 有 video/og:title。
/// 最多 PAGE_READY_WAIT_SECONDS 秒，超时返回 None（调用方按这条 URL 失败处理）。
pub async fn wait_page_ready(cdp: &mut CdpSession, expected_id: &str) -> Option<PageProbe> {
    let deadline = Instant::now() + Duration::from_secs(PAGE_READY_WAIT_SECONDS);
    loop {
        if let Some(probe) = probe_page(cdp).await {
            if probe.is_ready(expected_id) {
                return Some(probe);
            }
        }
        if Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(PAGE_READY_POLL_MS)).await;
    }
}
/// N11：评论清洗（≤40 字、去 @/链接/禁词）。模型空/失败时必须返回错误，
/// 不再发送固定模板，避免把“模型未生成”伪装成真实评论。
fn sanitize_comment(raw: &str) -> Result<String, String> {
    const BANNED: [&str; 7] = ["三连", "求关注", "互关", "点个赞", "投币", "私信", "加微信"];
    let mut text = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    for word in BANNED {
        text = text.replace(word, "");
    }
    text = text
        .split_whitespace()
        .filter(|part| !part.starts_with("http://") && !part.starts_with("https://") && !part.starts_with('@'))
        .collect::<Vec<_>>()
        .join(" ");
    let text: String = text.trim().chars().take(40).collect();
    if text.trim().is_empty() {
        Err("模型没有返回可用评论".to_string())
    } else {
        Ok(text.trim().to_string())
    }
}

fn comment_bubble(title: &str, comment: &str, platform: Platform) -> String {
    let short: String = title.trim().chars().take(12).collect();
    if platform == Platform::Xiaohongshu {
        format!("刚在小红书《{short}》下评论了一句：{comment}")
    } else {
        format!("刚给《{short}》评论了一句：{comment}")
    }
}

fn normalize_comment_match_text(value: &str) -> String {
    value
        .chars()
        .filter(|ch| !ch.is_whitespace() && !ch.is_ascii_punctuation())
        .filter(|ch| {
            !matches!(
                ch,
                '，' | '。' | '！' | '？' | '：' | '；' | '、' | '…' | '“' | '”' | '‘' | '’' | '（' | '）' | '《' | '》'
            )
        })
        .collect::<String>()
}

/// 评论回读匹配：去掉空白与标点后要求完整评论正文匹配（不再用 60% 前缀匹配他人相近评论）。
pub fn comment_in_text(page_text: &str, comment: &str) -> bool {
    let page = normalize_comment_match_text(page_text);
    let target = normalize_comment_match_text(comment);
    if target.is_empty() || page.is_empty() {
        return false;
    }
    page.contains(&target)
}

pub(super) fn comment_exact_normalized_match(editor_text: &str, comment: &str) -> bool {
    let left = normalize_comment_match_text(editor_text);
    let right = normalize_comment_match_text(comment);
    !right.is_empty() && left == right
}

struct FinishSignal(Option<tokio::sync::oneshot::Sender<()>>);

impl Drop for FinishSignal {
    fn drop(&mut self) {
        if let Some(tx) = self.0.take() {
            let _ = tx.send(());
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CommentWaitOutcome {
    Completed,
    Aborted,
    TimedOut,
}

async fn wait_for_comment_signal_with_deadline(
    stop: &AtomicBool,
    run_id_ref: &AtomicU64,
    run_id: u64,
    done_rx: &mut tokio::sync::oneshot::Receiver<()>,
    stop_notify: &tokio::sync::Notify,
    deadline: Duration,
) -> CommentWaitOutcome {
    let sleep = tokio::time::sleep(deadline);
    tokio::pin!(sleep);
    loop {
        if stop.load(Ordering::SeqCst) || run_id_ref.load(Ordering::SeqCst) != run_id {
            return CommentWaitOutcome::Aborted;
        }
        let notified = stop_notify.notified();
        tokio::pin!(notified);
        tokio::select! {
            _ = &mut *done_rx => {
                return if !stop.load(Ordering::SeqCst) && run_id_ref.load(Ordering::SeqCst) == run_id {
                    CommentWaitOutcome::Completed
                } else {
                    CommentWaitOutcome::Aborted
                };
            }
            _ = &mut notified => {
                if stop.load(Ordering::SeqCst) || run_id_ref.load(Ordering::SeqCst) != run_id {
                    return CommentWaitOutcome::Aborted;
                }
            }
            _ = &mut sleep => {
                return CommentWaitOutcome::TimedOut;
            }
        }
    }
}

#[cfg(test)]
async fn wait_for_comment_signal(
    stop: &AtomicBool,
    run_id_ref: &AtomicU64,
    run_id: u64,
    done_rx: &mut tokio::sync::oneshot::Receiver<()>,
) -> bool {
    let notify = tokio::sync::Notify::new();
    let deadline = Duration::from_secs(5);
    let started = Instant::now();
    loop {
        if stop.load(Ordering::SeqCst) || run_id_ref.load(Ordering::SeqCst) != run_id {
            return false;
        }
        let remaining = deadline.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return false;
        }
        tokio::select! {
            _ = &mut *done_rx => {
                return !stop.load(Ordering::SeqCst) && run_id_ref.load(Ordering::SeqCst) == run_id;
            }
            _ = notify.notified() => {}
            _ = tokio::time::sleep(Duration::from_millis(50).min(remaining)) => {}
        }
    }
}

fn page_matches_target(url: &str, platform: Platform, expected_id: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    if !platform.matches_url(trimmed) || !is_video_page(trimmed, platform) {
        return false;
    }
    expected_id.is_empty() || url_matches_video_id_strict(trimmed, expected_id, platform)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReadbackVerdict {
    verified: bool,
    editor_found: bool,
    editor_cleared: bool,
    still_editing: bool,
    page_changed: bool,
    identity_ok: bool,
    list_delta: i64,
    total_items: usize,
    matched_index: Option<usize>,
    matched_comment_id: Option<String>,
    already_present_before: bool,
}

#[derive(Debug, Clone, Default)]
struct ReadbackContext<'a> {
    pub platform: Option<Platform>,
    pub expected_id: &'a str,
    pub bound_doc_id: &'a str,
    pub expected_nickname: &'a str,
    pub unique_receipt_id: &'a str,
    pub veto_reason: bool,
}

fn item_time_clearly_stale(time_text: &str) -> bool {
    let t = time_text.trim();
    if t.is_empty() {
        return false;
    }
    t.contains("天前")
        || t.contains("小时前")
        || t.contains("周前")
        || t.contains("月前")
        || t.contains("年前")
        || t.contains("昨天")
        || t.contains("前天")
}

fn matching_comment_indices(
    probe: &serde_json::Value,
    comment: &str,
    expected_nickname: &str,
) -> Vec<(usize, Option<String>)> {
    let mut out = Vec::new();
    let expected_nick = expected_nickname.trim().to_ascii_lowercase();
    if let Some(items) = probe.get("replyItems").and_then(|value| value.as_array()) {
        for (fallback_idx, item) in items.iter().enumerate() {
            let text = item.get("text").and_then(|value| value.as_str()).unwrap_or("");
            if !comment_in_text(text, comment) {
                continue;
            }
            let author = item
                .get("author")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let is_self = item
                .get("isSelf")
                .and_then(|value| value.as_bool())
                .unwrap_or(false);
            if !expected_nick.is_empty()
                && !author.is_empty()
                && !is_self
                && !author.contains(&expected_nick)
                && !expected_nick.contains(&author)
            {
                continue;
            }
            let time_text = item
                .get("timeText")
                .and_then(|value| value.as_str())
                .unwrap_or("");
            if item_time_clearly_stale(time_text) {
                continue;
            }
            let idx = item
                .get("index")
                .and_then(|value| value.as_u64())
                .map(|value| value as usize)
                .unwrap_or(fallback_idx);
            let cid = item
                .get("commentId")
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            out.push((idx, cid));
        }
        return out;
    }
    let first_reply = probe
        .get("firstReply")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    if comment_in_text(first_reply, comment) {
        out.push((0, None));
    }
    out
}

fn find_comment_match_index(probe: &serde_json::Value, comment: &str) -> Option<usize> {
    matching_comment_indices(probe, comment, "")
        .first()
        .map(|(idx, _)| *idx)
}

fn verify_comment_readback_with_context(
    ctx: &ReadbackContext<'_>,
    before: Option<&serde_json::Value>,
    after: &serde_json::Value,
    comment: &str,
) -> ReadbackVerdict {
    let risk = after.get("risk").and_then(|v| v.as_bool()).unwrap_or(false);
    let logged_in = after.get("loggedIn").and_then(|v| v.as_bool()).unwrap_or(true);
    let doc_id = after.get("docId").and_then(|v| v.as_str()).unwrap_or("");
    let href = after.get("href").and_then(|v| v.as_str()).unwrap_or("");

    let doc_mismatch = !ctx.bound_doc_id.is_empty() && doc_id != ctx.bound_doc_id;
    let url_mismatch = match ctx.platform {
        Some(platform) => href.is_empty() || !page_matches_target(href, platform, ctx.expected_id),
        None => false,
    };
    let page_changed = ctx.veto_reason || doc_mismatch || url_mismatch;
    let identity_ok = logged_in && !risk;

    let editor_found = after
        .get("editorFound")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let editor_text = after
        .get("editorText")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .trim();
    let editor_cleared = editor_found && editor_text.is_empty();
    let still_editing = editor_found && comment_in_text(editor_text, comment);
    let pre_reply_count = before
        .and_then(|value| value.get("totalItems").or_else(|| value.get("replyCount")))
        .and_then(|item| item.as_u64())
        .unwrap_or(0) as i64;
    let total_items = after
        .get("totalItems")
        .or_else(|| after.get("replyCount"))
        .and_then(|value| value.as_u64())
        .unwrap_or(0) as usize;
    let list_delta = total_items as i64 - pre_reply_count;

    let before_matches = before
        .map(|probe| matching_comment_indices(probe, comment, ctx.expected_nickname))
        .unwrap_or_default();
    let after_matches = matching_comment_indices(after, comment, ctx.expected_nickname);
    let already_present_before = !before_matches.is_empty() && after_matches.len() <= before_matches.len();

    let (matched_index, matched_comment_id) = if !ctx.unique_receipt_id.is_empty() {
        after_matches
            .iter()
            .find(|(_, cid)| cid.as_deref() == Some(ctx.unique_receipt_id))
            .cloned()
            .unwrap_or_else(|| after_matches.first().cloned().unwrap_or((usize::MAX, None)))
    } else {
        after_matches.first().cloned().unwrap_or((usize::MAX, None))
    };
    let matched_index = if matched_index == usize::MAX {
        None
    } else {
        Some(matched_index)
    };
    let has_baseline_or_receipt = before.is_some()
        || (!ctx.unique_receipt_id.is_empty()
            && matched_comment_id.as_deref() == Some(ctx.unique_receipt_id));

    let verified = !page_changed
        && identity_ok
        && has_baseline_or_receipt
        && editor_found
        && editor_cleared
        && !still_editing
        && matched_index.is_some()
        && !already_present_before;
    ReadbackVerdict {
        verified,
        editor_found,
        editor_cleared,
        still_editing,
        page_changed,
        identity_ok,
        list_delta,
        total_items,
        matched_index,
        matched_comment_id,
        already_present_before,
    }
}

fn verify_comment_readback(
    before: Option<&serde_json::Value>,
    after: &serde_json::Value,
    comment: &str,
) -> ReadbackVerdict {
    verify_comment_readback_with_context(&ReadbackContext::default(), before, after, comment)
}

/// 启动时兜底：把上次异常退出（崩溃/被重启）留下的「未结束」会话补成 crash，
/// 有 items 就补算摘要。保证历史里永远不是「有内容但显示空白」。
fn recover_interrupted_sessions(store: &StoreHandle) {
    let now = now_seconds();
    let profile = store.profile();
    for summary in store.list_sessions(50) {
        if summary.ended_at.is_some() {
            continue;
        }
        let Some(mut session) = store.get_session(&summary.session_id) else {
            continue;
        };
        let last_seen = session
            .items
            .iter()
            .map(|item| item.last_seen_at)
            .max()
            .unwrap_or(session.started_at)
            .max(session.started_at);
        session.ended_at = Some(last_seen);
        session.stop_reason = Some(StopReason::Crash);
        if session.error_code.is_none() {
            session.error_code = Some("INTERRUPTED".to_string());
        }
        session.item_count = session.items.len() as u32;
        if session.digest.is_none() {
            session.digest = digest_for_items(
                &session.session_id,
                session.platform,
                &session.items,
                &profile,
                last_seen,
            );
        }
        store.save_session(&session);
        store.log(DiagnosticEntry {
            at: now,
            session_id: Some(session.session_id.clone()),
            channel: None,
            level: "warn".to_string(),
            code: "SESSION_RECOVERED".to_string(),
            message: format!(
                "reason=crash items={} has_digest={} from=endedAt_null",
                session.items.len(),
                session.digest.is_some()
            ),
        });
    }
}

/// 用已有条目补算一份摘要（与停止时同一套打分/模板）。
fn digest_for_items(
    session_id: &str,
    platform: Platform,
    items: &[ContentItem],
    profile: &UserProfile,
    created_at: u64,
) -> Option<Digest> {
    if items.is_empty() {
        return None;
    }
    let mut scored = items.to_vec();
    for item in &mut scored {
        item.verdict = Some(score(item, profile, item.source_confidence.max(0.1)));
    }
    let mut strong: Vec<ContentItem> = scored
        .iter()
        .filter(|item| {
            item.verdict.as_ref().and_then(|verdict| verdict.level) == Some(InterestLevel::Strong)
        })
        .cloned()
        .collect();
    let weak: Vec<ContentItem> = scored
        .iter()
        .filter(|item| {
            item.verdict.as_ref().and_then(|verdict| verdict.level) == Some(InterestLevel::Weak)
        })
        .cloned()
        .collect();
    if strong.is_empty() && scored.len() >= 2 {
        let mut relaxed = scored.clone();
        for item in relaxed.iter_mut().take(5) {
            if let Some(verdict) = item.verdict.as_mut() {
                verdict.level = Some(InterestLevel::Strong);
            }
        }
        strong = relaxed;
    }
    let draft = build_digest(session_id, platform, &strong, &weak, 5)?;
    Some(Digest {
        session_id: session_id.to_string(),
        theme_line: draft.theme_line,
        generator: draft.generator,
        status: DigestStatus::Pending,
        total_chars: draft.total_chars,
        created_at,
        items: draft.items,
        reflection: None,
        reflection_source: None,
    })
}

impl SessionEngine {

    /// 采集过程中增量落盘（历史记录不再只有启动时的空快照）。
    fn persist_runtime_session(&self) {
        let state = lock_state(&self.state);
        if state.session_id.is_empty() {
            return;
        }
        let session = VideoSession {
            session_id: state.session_id.clone(),
            platform: state.platform,
            account_id: state.account_id.clone(),
            started_at: state.started_at,
            ended_at: None,
            stop_reason: None,
            channel_capability: state.channel.capability,
            item_count: state.items.len() as u32,
            strong_count: state
                .items
                .iter()
                .filter(|item| {
                    item.verdict.as_ref().and_then(|verdict| verdict.level)
                        == Some(InterestLevel::Strong)
                })
                .count() as u32,
            filtered_count: state.filtered_count,
            error_code: state.error_code.clone(),
            schema_version: SCHEMA_VERSION,
            items: state.items.clone(),
            digest: None,
            comments: state.comments.clone(),
        };
        drop(state);
        self.store.save_session(&session);
    }

    /// 自检：把一条评论写进 live snapshot 并发气泡事件（不依赖采集是否成功）。
    pub fn selftest_comment(&self, app: &AppHandle, text: &str) {
        let now = now_seconds();
        self.store.log(DiagnosticEntry {
            at: now,
            session_id: Some(self.snapshot().session_id),
            channel: None,
            level: "info".to_string(),
            code: "COMMENT_SELFTEST".to_string(),
            message: format!("invoked text={}", text),
        });
        {
            let mut state = lock_state(&self.state);
            state.last_comment_text = text.to_string();
            state.last_comment_dry_run = true;
            state.last_comment_verified = false;
            state.last_comment_at = now;
        }
        let _ = app.emit(
            "video-comment-bubble",
            serde_json::json!({
                "kind": "selftest",
                "text": format!("小狗评论（预演）：{}", text),
            }),
        );
    }

    pub fn snapshot(&self) -> VideoSnapshot {
        let cfg = self.config();
        let state = lock_state(&self.state);
        let running = matches!(
            state.phase,
            Phase::Preparing | Phase::AwaitingLogin | Phase::Collecting | Phase::UserTakeover
        );
        let effective_dry_run = if running {
            cfg.comment_dry_run || !state.live_comment_authorized || state.live_comment_revoked
        } else {
            cfg.comment_dry_run
        };
        let effective_auto_comment = if running {
            cfg.auto_comment && !state.live_comment_revoked
        } else {
            cfg.auto_comment
        };
        VideoSnapshot {
            session_id: state.session_id.clone(),
            provider: state.provider.clone(),
            account_id: state.account_id.clone(),
            auto_comment: effective_auto_comment,
            logged_in: state.logged_in,
            phase: state.phase,
            running,
            interval_seconds: state.interval_seconds,
            max_minutes: state.max_minutes,
            steps: state.steps,
            item_count: state.items.len() as u32,
            strong_count: state
                .items
                .iter()
                .filter(|item| {
                    item.verdict.as_ref().and_then(|verdict| verdict.level)
                        == Some(InterestLevel::Strong)
                })
                .count() as u32,
            filtered_count: state.filtered_count,
            comment_dry_run: effective_dry_run,
            comment_count: state.comment_count,
            comment_dry_run_count: state.comment_dry_run_count,
            last_comment_text: state.last_comment_text.clone(),
            last_comment_dry_run: state.last_comment_dry_run,
            last_comment_verified: state.last_comment_verified,
            last_comment_at: state.last_comment_at,
            xhs_login_known: state.xhs_login_known,
            xhs_login_ok: state.xhs_login_ok,
            xhs_login_name: state.xhs_login_name.clone(),
            started_at: if state.started_at == 0 {
                None
            } else {
                Some(state.started_at)
            },
            ended_at: state.ended_at,
            last_action_at: state.last_action_at,
            current_url: state.current_url.clone(),
            waiting_for_browser: state.waiting_for_browser,
            foreground_title: state.foreground_title.clone(),
            foreground_process: state.foreground_process.clone(),
            channel: state.channel.clone(),
            pending_count: self.store.pending_count() as u32,
            persist_failed: state.persist_failed || self.store.persist_failed(),
            degraded: state.degraded,
            error_code: state.error_code.clone(),
            error: state.error_message.clone(),
        }
    }

    fn browser_alive(&self) -> bool {
        match self.browser.lock() {
            Ok(mut browser) => browser
                .as_mut()
                .map(|owned| owned.instance.is_alive())
                .unwrap_or(false),
            Err(poisoned) => poisoned
                .into_inner()
                .as_mut()
                .map(|owned| owned.instance.is_alive())
                .unwrap_or(false),
        }
    }

    pub(super) fn browser_alive_for_run(&self, run_id: u64) -> bool {
        match self.browser.lock() {
            Ok(mut browser) => browser
                .as_mut()
                .filter(|owned| owned.run_id == run_id)
                .map(|owned| owned.instance.is_alive())
                .unwrap_or(false),
            Err(poisoned) => poisoned
                .into_inner()
                .as_mut()
                .filter(|owned| owned.run_id == run_id)
                .map(|owned| owned.instance.is_alive())
                .unwrap_or(false),
        }
    }

    /// 取出（并关闭）内存里记录的专用浏览器实例。
    fn take_browser(&self) -> Option<OwnedBrowser> {
        match self.browser.lock() {
            Ok(mut browser) => browser.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        }
    }

    fn take_browser_for_run(&self, run_id: u64) -> Option<BrowserInstance> {
        let mut browser = match self.browser.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if browser.as_ref().map(|owned| owned.run_id) == Some(run_id) {
            browser.take().map(|owned| owned.instance)
        } else {
            None
        }
    }

    fn close_browser_instance(&self) {
        if let Some(mut owned) = self.take_browser() {
            owned.instance.close();
        }
        browser::clear_marker();
    }

    fn close_browser_for_run(&self, run_id: u64) {
        if let Some(mut instance) = self.take_browser_for_run(run_id) {
            instance.close();
            browser::clear_marker();
        }
    }

    /// 装上本次要用的实例；同时把 CDP 端口写进运行态（评论等一次性操作要用）。
    fn install_browser(&self, run_id: u64, instance: BrowserInstance) -> u16 {
        let handle = instance.handle().clone();
        if let Some(mut previous) = self.take_browser() {
            previous.instance.close();
        }
        match self.browser.lock() {
            Ok(mut browser) => *browser = Some(OwnedBrowser { run_id, instance }),
            Err(poisoned) => *poisoned.into_inner() = Some(OwnedBrowser { run_id, instance }),
        }
        browser::write_marker(&handle);
        if run_id != 0 {
            let mut state = lock_state(&self.state);
            if state.run_id == run_id {
                state.cdp_port = handle.port;
            }
        }
        handle.port
    }

    /// 内存里同 profile、仍存活且 CDP 可用的实例。
    fn owned_reusable(&self, profile: &std::path::Path) -> bool {
        match self.browser.lock() {
            Ok(mut browser) => match browser.as_mut() {
                Some(owned) => {
                    owned.instance.is_alive()
                        && browser::same_profile(&owned.instance.handle().profile_dir, profile)
                        && browser::cdp_ready(owned.instance.handle().port)
                }
                None => false,
            },
            Err(poisoned) => match poisoned.into_inner().as_mut() {
                Some(owned) => {
                    owned.instance.is_alive()
                        && browser::same_profile(&owned.instance.handle().profile_dir, profile)
                        && browser::cdp_ready(owned.instance.handle().port)
                }
                None => false,
            },
        }
    }

    fn cancel_comment_task(&self, target_run_id: Option<u64>) {
        let mut guard = match self.comment_task.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let matches = match (guard.as_ref(), target_run_id) {
            (Some((task_run, _)), Some(expected)) => *task_run == expected,
            (Some(_), None) => true,
            (None, _) => false,
        };
        if matches {
            if let Some((_, handle)) = guard.take() {
                handle.abort();
            }
        }
        self.stop_notify.notify_waiters();
    }

    fn set_channel_platform(&self, platform: Platform) -> ChannelState {
        let mut channels = match self.channel.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        channels.set_platform(platform);
        channels.active()
    }

    fn record_channel_success(&self, now: u64, run_id: u64) {
        let active = {
            let mut channels = match self.channel.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            channels.record_success(now);
            channels.active()
        };
        let mut state = lock_state(&self.state);
        if state.run_id == run_id {
            state.channel = active;
        }
    }

    fn record_channel_failure(&self, reason: FailureReason, now: u64, run_id: u64) {
        let active = {
            let mut channels = match self.channel.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            channels.record_failure(reason, now);
            channels.active()
        };
        let mut state = lock_state(&self.state);
        if state.run_id == run_id {
            state.channel = active;
        }
    }

    #[cfg(test)]
    fn new_for_test(root: &std::path::Path) -> Arc<Self> {
        Arc::new(SessionEngine {
            store: StoreHandle::memory(),
            accounts: Mutex::new(AccountStore::load(root)),
            state: Mutex::new(RuntimeState::default()),
            config: Mutex::new(VideoConfig::default()),
            channel: Mutex::new(ChannelManager::new()),
            guard: Mutex::new(Guard::default_guard()),
            browser: Mutex::new(None),
            comment_task: Mutex::new(None),
            pending_proposal: Mutex::new(None),
            proposal_seq: AtomicU64::new(0),
            comment_exec_lock: tokio::sync::Mutex::new(()),
            stop_notify: Arc::new(tokio::sync::Notify::new()),
            stop: AtomicBool::new(false),
            run_id: AtomicU64::new(0),
        })
    }

    fn begin_terminate_state(
        &self,
        run_id: u64,
        reason: StopReason,
        error_code: &str,
        error_message: &str,
    ) -> Option<(Option<String>, ChannelType)> {
        let mut state = lock_state(&self.state);
        if state.run_id != run_id || state.finalized {
            return None;
        }
        self.stop.store(true, Ordering::SeqCst);
        if self.run_id.load(Ordering::SeqCst) == run_id {
            self.run_id.fetch_add(1, Ordering::SeqCst);
        }
        if reason == StopReason::LoginRequired {
            state.logged_in = Some(false);
        }
        if matches!(reason, StopReason::RiskControl | StopReason::LoginRequired) {
            state.xhs_login_ok = false;
            state.xhs_login_name.clear();
        }
        state.error_code = Some(error_code.to_string());
        state.error_message = Some(error_message.to_string());
        state.waiting_for_browser = false;
        let channel = state.channel.channel_type;
        let session_id = if state.session_id.is_empty() {
            None
        } else {
            Some(state.session_id.clone())
        };
        Some((session_id, channel))
    }

    /// 统一生命周期终态仲裁（风控 / 登录墙 / 浏览器关闭 / 人工停止）。
    /// 按 `run_id` 幂等：取消评论子任务、置停止、写错误与原因，并立即进入终态与释放浏览器。
    pub(super) fn terminate_run_with_reason(
        self: &Arc<Self>,
        app: &AppHandle,
        run_id: u64,
        reason: StopReason,
        error_code: &str,
        error_message: &str,
        produce_digest: bool,
    ) -> bool {
        let Some((session_id, channel)) =
            self.begin_terminate_state(run_id, reason, error_code, error_message)
        else {
            return false;
        };
        self.cancel_comment_task(Some(run_id));
        // T-62：会话结束即通知桌宠清掉本轮视频情绪/提案气泡。
        let _ = app.emit(
            "video-content-mood-clear",
            serde_json::json!({
                "sessionId": session_id,
                "reason": error_code,
            }),
        );
        self.store.log(DiagnosticEntry {
            at: now_seconds(),
            session_id,
            channel: Some(channel),
            level: "error".to_string(),
            code: error_code.to_string(),
            message: error_message.to_string(),
        });
        self.finish_run(app, run_id, reason, produce_digest);
        true
    }

    fn terminate_active_run_for_risk(self: &Arc<Self>, app: &AppHandle) {
        let active_run = {
            let state = lock_state(&self.state);
            if matches!(
                state.phase,
                Phase::Preparing | Phase::AwaitingLogin | Phase::Collecting | Phase::UserTakeover
            ) {
                Some(state.run_id)
            } else {
                None
            }
        };
        if let Some(run_id) = active_run {
            self.terminate_run_with_reason(
                app,
                run_id,
                StopReason::RiskControl,
                "RISK_CONTROL",
                login::RISK_MESSAGE,
                false,
            );
        } else {
            self.stop.store(true, Ordering::SeqCst);
            self.set_runtime_error("RISK_CONTROL", login::RISK_MESSAGE);
        }
    }

    /// 启动失败时把本次启动的浏览器关掉，并落一条诊断日志（QA U1/U4）。
    fn fail_start_for_run(
        self: &Arc<Self>,
        app: &AppHandle,
        run_id: u64,
        code: &str,
        message: &str,
        detail: &str,
    ) -> VideoError {
        self.close_browser_for_run(run_id);
        let entry = {
            let mut state = lock_state(&self.state);
            if state.run_id == run_id {
                state.error_code = Some(code.to_string());
                state.error_message = Some(message.to_string());
                state.waiting_for_browser = false;
                Some(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: if state.session_id.is_empty() {
                        None
                    } else {
                        Some(state.session_id.clone())
                    },
                    channel: Some(state.channel.channel_type),
                    level: "error".to_string(),
                    code: code.to_string(),
                    message: format!("{message}{detail}"),
                })
            } else {
                None
            }
        };
        if let Some(entry) = entry {
            self.store.log(entry);
        }
        self.finish_run(app, run_id, StopReason::BrowserUnavailable, false);
        VideoError::with_detail(code, message, detail)
    }

    fn set_runtime_error_for_run(&self, run_id: u64, code: &str, message: &str) {
        let entry = {
            let mut state = lock_state(&self.state);
            if state.run_id != run_id {
                return;
            }
            state.error_code = Some(code.to_string());
            state.error_message = Some(message.to_string());
            state.waiting_for_browser = false;
            DiagnosticEntry {
                at: now_seconds(),
                session_id: if state.session_id.is_empty() {
                    None
                } else {
                    Some(state.session_id.clone())
                },
                channel: Some(state.channel.channel_type),
                level: "error".to_string(),
                code: code.to_string(),
                message: message.to_string(),
            }
        };
        self.store.log(entry);
    }

    fn set_runtime_error(&self, code: &str, message: &str) {
        // 错误必须同时进「持久状态」和诊断日志：
        // 持久状态保证面板重挂载后还能看到，日志保证 DSH /api/video/diagnostics 能排障（QA U3/U4）。
        let entry = {
            let mut state = lock_state(&self.state);
            state.error_code = Some(code.to_string());
            state.error_message = Some(message.to_string());
            state.waiting_for_browser = false;
            DiagnosticEntry {
                at: now_seconds(),
                session_id: if state.session_id.is_empty() {
                    None
                } else {
                    Some(state.session_id.clone())
                },
                channel: Some(state.channel.channel_type),
                level: "error".to_string(),
                code: code.to_string(),
                message: message.to_string(),
            }
        };
        self.store.log(entry);
    }

    pub fn config(&self) -> VideoConfig {
        match self.config.lock() {
            Ok(config) => config.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    pub fn accounts(&self) -> Vec<AgentAccount> {
        self.accounts.lock().map(|accounts| accounts.list()).unwrap_or_default()
    }

    pub fn active_account(&self) -> Option<AgentAccount> {
        self.accounts.lock().ok().and_then(|accounts| accounts.active())
    }

    pub fn create_account(
        &self,
        platform: Platform,
        display_name: String,
        handle: String,
        persona: String,
        goals: String,
    ) -> VideoResult<AgentAccount> {
        let mut accounts = self.accounts.lock().map_err(|_| VideoError::new("ACCOUNT_ERROR", "小狗账号状态不可用。"))?;
        let profile_id = format!("dog-{}-{}", now_seconds(), accounts.list().len() + 1);
        accounts
            .create(
                platform,
                display_name,
                handle,
                persona,
                goals,
                browser::account_profile_dir(&profile_id),
            )
            .map_err(|message| VideoError::new("ACCOUNT_INVALID", message))
    }

    pub fn set_active_account(&self, account_id: &str) -> VideoResult<AgentAccount> {
        self.accounts
            .lock()
            .map_err(|_| VideoError::new("ACCOUNT_ERROR", "小狗账号状态不可用。"))?
            .set_active(account_id)
            .map_err(|message| VideoError::new("ACCOUNT_NOT_FOUND", message))
    }

    pub fn mark_account_ready(&self, account_id: &str) -> VideoResult<AgentAccount> {
        self.accounts
            .lock()
            .map_err(|_| VideoError::new("ACCOUNT_ERROR", "小狗账号状态不可用。"))?
            .mark_ready(account_id)
            .map_err(|message| VideoError::new("ACCOUNT_NOT_FOUND", message))
    }

    pub fn update_config(&self, patch: &VideoConfigPatch) -> VideoResult<VideoConfig> {
        let (mut next, running_session) = {
            let mut config = match self.config.lock() {
                Ok(config) => config,
                Err(poisoned) => poisoned.into_inner(),
            };
            let base = config.clone();
            let candidate = apply_patch(&base, patch)
                .map_err(|message| VideoError::new("INVALID_CONFIG", message))?;
            let state = lock_state(&self.state);
            let running = matches!(
                state.phase,
                Phase::Preparing | Phase::AwaitingLogin | Phase::Collecting | Phase::UserTakeover
            );
            let mut next = candidate;
            if running {
                let wants_live_upgrade = (patch.comment_dry_run == Some(false)
                    && (!state.live_comment_authorized || state.live_comment_revoked))
                    || (patch.auto_comment == Some(true)
                        && (!base.auto_comment || state.live_comment_revoked || !state.live_comment_authorized))
                    // T-62：运行中不能把「逐条确认」关掉来放宽实发门槛。
                    || (base.comment_confirm
                        && patch.comment_confirm == Some(false)
                        && state.live_comment_authorized
                        && !state.live_comment_revoked);
                if wants_live_upgrade {
                    return Err(VideoError::new(
                        "SESSION_RUNNING",
                        "运行中的会话不能升级自动评论实发权限。",
                    ));
                }
                // 普通配置更新绝不能升级已有在跑会话的实发授权。
                if !state.live_comment_authorized || state.live_comment_revoked {
                    next.comment_dry_run = true;
                }
            }
            *config = next.clone();
            (next, running)
        };
        if running_session {
            let mut state = lock_state(&self.state);
            let still_running = matches!(
                state.phase,
                Phase::Preparing | Phase::AwaitingLogin | Phase::Collecting | Phase::UserTakeover
            );
            if still_running {
                let revokes = patch.comment_dry_run == Some(true)
                    || patch.auto_comment == Some(false)
                    || patch
                        .provider
                        .map(|provider| provider != state.platform)
                        .unwrap_or(false);
                if revokes {
                    state.live_comment_revoked = true;
                    next.comment_dry_run = true;
                }
            }
        }
        Ok(next)
    }

    fn next_proposal_id(&self, run_id: u64) -> String {
        let seq = self.proposal_seq.fetch_add(1, Ordering::SeqCst) + 1;
        format!("proposal-{run_id}-{}-{seq}", now_unix_ms())
    }

    fn clear_pending_proposal(&self, proposal_id: &str) {
        let mut guard = match self.pending_proposal.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if guard.as_ref().map(|pending| pending.proposal_id.as_str()) == Some(proposal_id) {
            *guard = None;
        }
    }

    /// T-62：用户对评论提案的显式决定。只接受当前 pending 的 proposalId，
    /// 不接收正文/URL，也不经过 chat/agent 权限层；重复调用幂等返回 already-decided。
    pub fn decide_video_comment(&self, proposal_id: &str, approve: bool) -> ProposalDecisionResult {
        let pending = {
            let mut guard = match self.pending_proposal.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            let Some(current) = guard.as_ref() else {
                return ProposalDecisionResult {
                    accepted: false,
                    reason: Some("already-decided".to_string()),
                };
            };
            if current.proposal_id != proposal_id {
                return ProposalDecisionResult {
                    accepted: false,
                    reason: Some("not-found".to_string()),
                };
            }
            guard.take()
        };
        let Some(mut pending) = pending else {
            return ProposalDecisionResult {
                accepted: false,
                reason: Some("already-decided".to_string()),
            };
        };
        if !self.comment_run_active(pending.run_id) {
            return ProposalDecisionResult {
                accepted: false,
                reason: Some("session-stopped".to_string()),
            };
        }
        if now_unix_ms() >= pending.expires_at_ms {
            return ProposalDecisionResult {
                accepted: false,
                reason: Some("expired".to_string()),
            };
        }
        let sent = pending
            .sender
            .take()
            .map(|sender| sender.send(if approve { ProposalDecision::Approve } else { ProposalDecision::Decline }).is_ok())
            .unwrap_or(false);
        if sent {
            ProposalDecisionResult {
                accepted: true,
                reason: None,
            }
        } else {
            ProposalDecisionResult {
                accepted: false,
                reason: Some("already-decided".to_string()),
            }
        }
    }

    fn live_comment_permitted(
        &self,
        run_id: u64,
        platform: Platform,
        account_id: Option<&str>,
    ) -> bool {
        if !self.comment_run_active(run_id) {
            return false;
        }
        let config = self.config();
        if !config.auto_comment || config.comment_dry_run {
            return false;
        }
        let state = lock_state(&self.state);
        state.run_id == run_id
            && !state.finalized
            && state.live_comment_authorized
            && !state.live_comment_revoked
            && state.platform == platform
            && state.account_id.as_deref() == account_id
    }

    fn try_prepare_start(
        &self,
        provider: Platform,
        patch: Option<&VideoConfigPatch>,
        requested_account_id: Option<&str>,
    ) -> VideoResult<(VideoConfig, Option<AgentAccount>, Option<VideoCommentModelConfig>, bool)> {
        let comment_model = patch.and_then(|value| value.comment_model.clone());
        let account = {
            let accounts = self
                .accounts
                .lock()
                .map_err(|_| VideoError::new("ACCOUNT_ERROR", "小狗账号状态不可用。"))?;
            let requested_raw = requested_account_id
                .map(str::trim)
                .filter(|id| !id.is_empty());
            if let Some(raw_id) = requested_raw {
                let valid_id = login::profile_id(Some(raw_id))
                    .ok_or_else(|| VideoError::new("ACCOUNT_NOT_FOUND", "找不到这个小狗账号。"))?;
                let account = accounts
                    .list()
                    .into_iter()
                    .find(|item| item.id == valid_id)
                    .ok_or_else(|| VideoError::new("ACCOUNT_NOT_FOUND", "找不到这个小狗账号。"))?;
                if account.platform != provider {
                    return Err(VideoError::new(
                        "ACCOUNT_PLATFORM_MISMATCH",
                        "小狗账号的平台和当前刷视频平台不一致。",
                    ));
                }
                Some(account)
            } else {
                None
            }
        };
        let account_id_ref = account.as_ref().map(|item| item.id.as_str());
        let (candidate_config, live_authorized) = {
            let base = self.config();
            let mut next = if let Some(patch) = patch {
                apply_patch(&base, patch)
                    .map_err(|message| VideoError::new("INVALID_CONFIG", message))?
            } else {
                base
            };
            let live_authorized = patch_grants_live_comment(patch, &next, provider, account_id_ref);
            if !live_authorized {
                // 缺少绑定平台与账号的显式确认时，强制保持预演。
                next.comment_dry_run = true;
            }
            validate_config(&next)
                .map_err(|message| VideoError::new("INVALID_CONFIG", message))?;
            (next, live_authorized)
        };
        Ok((candidate_config, account, comment_model, live_authorized))
    }

    fn claim_start_slot(
        &self,
        provider: Platform,
        account_id: Option<String>,
        profile: std::path::PathBuf,
        candidate_config: &VideoConfig,
        comment_model: Option<VideoCommentModelConfig>,
        live_authorized: bool,
    ) -> Result<(u64, String, u64), VideoSnapshot> {
        let effective_live = live_authorized
            && candidate_config.auto_comment
            && !candidate_config.comment_dry_run;
        let mut start_config = candidate_config.clone();
        if !effective_live {
            start_config.comment_dry_run = true;
        }
        let claimed = {
            let mut state = lock_state(&self.state);
            if matches!(
                state.phase,
                Phase::Preparing | Phase::AwaitingLogin | Phase::Collecting | Phase::UserTakeover
            ) {
                drop(state);
                return Err(self.snapshot());
            }
            let next_run_id = self.run_id.fetch_add(1, Ordering::SeqCst) + 1;
            self.stop.store(false, Ordering::SeqCst);
            let session_id = new_session_id(provider);
            let started_at = now_seconds();
            *state = RuntimeState {
                run_id: next_run_id,
                finalized: false,
                session_id: session_id.clone(),
                phase: Phase::Preparing,
                platform: provider,
                provider: provider.as_str().to_string(),
                account_id: account_id.clone(),
                profile_dir: profile,
                live_comment_authorized: effective_live,
                live_comment_revoked: false,
                interval_seconds: start_config.page_interval_seconds,
                max_minutes: start_config.max_minutes,
                sample_interval_seconds: start_config.sample_interval_seconds,
                comment_model,
                started_at,
                ..RuntimeState::default()
            };
            (next_run_id, session_id, started_at)
        };
        self.cancel_comment_task(None);
        {
            let mut cfg = match self.config.lock() {
                Ok(config) => config,
                Err(poisoned) => poisoned.into_inner(),
            };
            *cfg = start_config.clone();
        }
        let channel_state = self.set_channel_platform(provider);
        {
            let mut state = lock_state(&self.state);
            if state.run_id != claimed.0 {
                return Err(self.snapshot());
            }
            state.channel = channel_state.clone();
            let mut diagnostics = 0;
            try_transition(&mut state.phase, Phase::Collecting, &mut diagnostics);
            state.diagnostics = diagnostics;
        }
        let mut session = VideoSession::new(claimed.1.clone(), provider, claimed.2);
        session.account_id = account_id;
        session.channel_capability = channel_state.capability;
        self.store.save_session(&session);
        self.store.log(DiagnosticEntry {
            at: claimed.2,
            session_id: Some(claimed.1.clone()),
            channel: None,
            level: "info".to_string(),
            code: "SESSION_STARTED".to_string(),
            message: format!(
                "provider={} interval={}s max={}min liveAuthorized={}",
                provider.as_str(),
                start_config.page_interval_seconds,
                start_config.max_minutes,
                effective_live
            ),
        });
        Ok(claimed)
    }

    pub async fn start(
        self: &Arc<Self>,
        app: AppHandle,
        provider: Platform,
        patch: Option<VideoConfigPatch>,
        requested_account_id: Option<String>,
    ) -> VideoResult<VideoSnapshot> {
        // 1) 纯无副作用校验：禁止在确认抢占运行权前改写 config / channel / state。
        let (candidate_config, account, comment_model, live_authorized) = self.try_prepare_start(
            provider,
            patch.as_ref(),
            requested_account_id.as_deref(),
        )?;
        let account_id = account.as_ref().map(|item| item.id.clone());
        let profile = account
            .as_ref()
            .map(|item| browser::resolve_profile(&item.profile_dir))
            .unwrap_or_else(browser::profile_dir);

        // 2) 原子检查并发并抢占启动权（无嵌套锁，already_running 时零污染）。
        let (run_id, _session_id, _started_at) = match self.claim_start_slot(
            provider,
            account_id.clone(),
            profile.clone(),
            &candidate_config,
            comment_model,
            live_authorized,
        ) {
            Ok(claimed) => claimed,
            Err(existing_snapshot) => return Ok(existing_snapshot),
        };

        // U1：专用浏览器只允许「一个 profile 一个实例」。
        let port = if self.owned_reusable(&profile) {
            let port = {
                let mut browser = match self.browser.lock() {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if let Some(owned) = browser.as_mut() {
                    owned.run_id = run_id;
                    owned.instance.handle().port
                } else {
                    0
                }
            };
            let mut state = lock_state(&self.state);
            if state.run_id == run_id {
                state.cdp_port = port;
            }
            port
        } else if let Some(handle) = browser::find_reusable(&profile) {
            let port = handle.port;
            self.install_browser(run_id, BrowserInstance::External(handle));
            port
        } else {
            let closed = browser::close_profile_instance(&profile);
            if closed > 0 {
                self.store.log(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: None,
                    channel: None,
                    level: "info".to_string(),
                    code: "STALE_BROWSER_CLOSED".to_string(),
                    message: format!(
                        "启动了新专用浏览器前，先关闭了上一个占用同一登录 profile 的残留实例（{closed} 个）。"
                    ),
                });
            }
            self.close_browser_for_run(run_id);
            let port = match browser::pick_port(browser::DEFAULT_PORT) {
                Ok(port) => port,
                Err(error) => {
                    self.abort_start_for_run(run_id, Phase::Stopped, &error.code, &error.message);
                    self.finish_run(&app, run_id, StopReason::BrowserUnavailable, false);
                    return Err(error);
                }
            };
            let process = match browser::launch(provider, port, &profile, false) {
                Ok(process) => process,
                Err(error) => {
                    self.abort_start_for_run(run_id, Phase::Stopped, &error.code, &error.message);
                    self.finish_run(&app, run_id, StopReason::BrowserUnavailable, false);
                    return Err(error);
                }
            };
            let handle = process.handle.clone();
            if !browser::wait_for_cdp_async(port, browser::CDP_READY_TIMEOUT).await {
                let mut process = process;
                process.close();
                let error = self.fail_start_for_run(
                    &app,
                    run_id,
                    "CDP_UNAVAILABLE",
                    "小狗专用浏览器启动后没有打开调试端口，本轮已停止。",
                    &format!("port={port} profile={}", profile.display()),
                );
                return Err(error);
            }
            if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
                let mut process = process;
                process.close();
                return Ok(self.snapshot());
            }
            browser::write_marker(&handle);
            self.install_browser(run_id, BrowserInstance::Owned(process));
            port
        };
        if let Some(account_id) = account_id.as_deref() {
            let _ = self.accounts.lock().map_err(|_| ()).and_then(|mut accounts| accounts.mark_run(account_id).map_err(|_| ())); 
        }

        let engine = self.clone();
        let app_for_loop = app.clone();
        tauri::async_runtime::spawn(async move {
            engine.run(app_for_loop, port, run_id).await;
        });

        Ok(self.snapshot())
    }

    fn abort_start_for_run(&self, run_id: u64, phase: Phase, code: &str, message: &str) {
        let session_id = {
            let mut state = lock_state(&self.state);
            if state.run_id != run_id {
                return;
            }
            state.phase = phase;
            state.error_code = Some(code.to_string());
            state.error_message = Some(message.to_string());
            if state.session_id.is_empty() {
                None
            } else {
                Some(state.session_id.clone())
            }
        };
        self.store.log(DiagnosticEntry {
            at: now_seconds(),
            session_id,
            channel: None,
            level: "error".to_string(),
            code: code.to_string(),
            message: message.to_string(),
        });
    }

    fn abort_start(&self, phase: Phase, code: &str, message: &str) {
        let session_id = {
            let mut state = lock_state(&self.state);
            state.phase = phase;
            state.error_code = Some(code.to_string());
            state.error_message = Some(message.to_string());
            if state.session_id.is_empty() {
                None
            } else {
                Some(state.session_id.clone())
            }
        };
        self.store.log(DiagnosticEntry {
            at: now_seconds(),
            session_id,
            channel: None,
            level: "error".to_string(),
            code: code.to_string(),
            message: message.to_string(),
        });
    }

    /// 停止会话：只做「发信号 + 落一条停止日志 + 返回快照」，
    /// 写终态/生成摘要/关浏览器全部丢到后台阻塞线程，命令立即返回（用户点停止不再卡界面）。
    pub fn stop(self: &Arc<Self>, app: &AppHandle, reason: Option<StopReason>) -> VideoSnapshot {
        self.stop.store(true, Ordering::SeqCst);
        self.run_id.fetch_add(1, Ordering::SeqCst);
        let stop_reason = reason.unwrap_or(StopReason::UserStop);
        let target_run = {
            let mut state = lock_state(&self.state);
            let running = matches!(
                state.phase,
                Phase::Preparing | Phase::AwaitingLogin | Phase::Collecting | Phase::UserTakeover
            );
            if running {
                let target_run_id = state.run_id;
                let session_id = state.session_id.clone();
                let items_len = state.items.len();
                let filtered = state.filtered_count;
                state.phase = Phase::Stopped;
                state.stop_reason = Some(stop_reason);
                Some((target_run_id, session_id, items_len, filtered))
            } else {
                let mut diagnostics = 0;
                if try_transition(&mut state.phase, Phase::Stopped, &mut diagnostics) {
                    state.stop_reason = Some(stop_reason);
                    state.ended_at = Some(now_seconds());
                }
                None
            }
        };
        self.cancel_comment_task(None);
        if let Some((target_run_id, session_id, items_len, filtered)) = target_run {
            self.store.log(DiagnosticEntry {
                at: now_seconds(),
                session_id: Some(session_id),
                channel: None,
                level: "info".to_string(),
                code: "SESSION_STOPPED".to_string(),
                message: format!(
                    "reason={:?} items={} filtered={}",
                    stop_reason, items_len, filtered
                ),
            });
            let engine = self.clone();
            let app_for_cleanup = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                engine.finish_run(&app_for_cleanup, target_run_id, stop_reason, true);
            });
            let snapshot = self.snapshot();
            let _ = app.emit("video-session-updated", snapshot.clone());
            return snapshot;
        }

        let engine = self.clone();
        tauri::async_runtime::spawn_blocking(move || engine.close_browser_instance());
        self.snapshot()
    }

    /// 命令耗时埋点：>200ms 记 SLOW_COMMAND，>1s 记 VERY_SLOW_COMMAND。
    pub fn command_cost(&self, name: &str, ms: u64) {
        if ms < 200 {
            return;
        }
        let (code, level) = if ms >= 1000 {
            ("VERY_SLOW_COMMAND", "warn")
        } else {
            ("SLOW_COMMAND", "info")
        };
        self.store.log(DiagnosticEntry {
            at: now_seconds(),
            session_id: None,
            channel: None,
            level: level.to_string(),
            code: code.to_string(),
            message: format!("name={} ms={}", name, ms),
        });
    }

    /// 统一写诊断日志，避免每处都手写 DiagnosticEntry。
    fn log_event(
        &self,
        session_id: Option<&str>,
        channel: Option<ChannelType>,
        level: &str,
        code: &str,
        message: impl Into<String>,
    ) {
        self.store.log(DiagnosticEntry {
            at: now_seconds(),
            session_id: session_id.map(str::to_string),
            channel,
            level: level.to_string(),
            code: code.to_string(),
            message: message.into(),
        });
    }

    /// 清理同 `expected_profile` 占用在调试端口 9333..=9338 上的其它实例；外部/未知浏览器只记冲突绝不盲杀。
    async fn enforce_single_profile_browser(
        &self,
        kept_port: u16,
        expected_profile: &std::path::Path,
        session_id: &str,
    ) -> usize {
        let mut alive: Vec<u16> = Vec::new();
        for candidate in 9333u16..=9338 {
            if port_alive(candidate).await {
                alive.push(candidate);
            }
        }
        if alive.len() <= 1 {
            return 0;
        }
        let marker = browser::read_marker();
        let processes = browser::list_debug_browsers();
        let mut closed = 0usize;
        let mut conflicts: Vec<u16> = Vec::new();
        for candidate in alive.iter().copied() {
            if candidate == kept_port {
                continue;
            }
            if browser::port_belongs_to_profile(
                candidate,
                expected_profile,
                marker.as_ref(),
                &processes,
            ) {
                if shutdown_browser(candidate).await {
                    closed += 1;
                }
            } else {
                conflicts.push(candidate);
            }
        }
        if closed > 0 {
            self.log_event(
                Some(session_id),
                None,
                "warn",
                "BROWSER_ENFORCED_SINGLE",
                format!("closed={} kept_port={} alive={:?}", closed, kept_port, alive),
            );
        }
        if !conflicts.is_empty() {
            self.log_event(
                Some(session_id),
                None,
                "warn",
                "PORT_CONFLICT",
                format!(
                    "kept_port={} external_ports={:?} action=kept",
                    kept_port, conflicts
                ),
            );
        }
        closed
    }

    fn browser_port_for_run(&self, run_id: u64) -> Option<u16> {
        match self.browser.lock() {
            Ok(browser) => browser
                .as_ref()
                .filter(|owned| owned.run_id == run_id)
                .map(|owned| owned.instance.handle().port),
            Err(poisoned) => poisoned
                .into_inner()
                .as_ref()
                .filter(|owned| owned.run_id == run_id)
                .map(|owned| owned.instance.handle().port),
        }
    }

    /// CDP 完全不可用时才走的唯一重启路径：
    /// 关旧实例 → 重新 launch → wait_for_cdp → 连新端口。端口可能变化。
    async fn restart_browser(
        &self,
        platform: Platform,
        session_id: &str,
        run_id: u64,
    ) -> Option<CdpSession> {
        if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
            return None;
        }
        self.log_event(
            Some(session_id),
            None,
            "warn",
            "BROWSER_RESTART",
            "step=close reason=cdp_unavailable",
        );
        self.close_browser_for_run(run_id);
        tokio::time::sleep(Duration::from_secs(1)).await;
        if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
            return None;
        }
        let profile = {
            let state = lock_state(&self.state);
            if state.run_id != run_id {
                return None;
            }
            if !state.profile_dir.as_os_str().is_empty() {
                state.profile_dir.clone()
            } else {
                browser::profile_dir()
            }
        };
        let port = match browser::pick_port(browser::DEFAULT_PORT) {
            Ok(port) => port,
            Err(error) => {
                self.log_event(
                    Some(session_id),
                    None,
                    "error",
                    "BROWSER_RESTART",
                    format!("ok=false step=pick_port reason={}", error.message),
                );
                return None;
            }
        };
        let process = match browser::launch(platform, port, &profile, false) {
            Ok(process) => process,
            Err(error) => {
                self.log_event(
                    Some(session_id),
                    None,
                    "error",
                    "BROWSER_RESTART",
                    format!("ok=false step=launch reason={}", error.message),
                );
                return None;
            }
        };
        let handle = process.handle.clone();
        if !browser::wait_for_cdp_async(port, browser::CDP_READY_TIMEOUT).await {
            let mut process = process;
            process.close();
            self.log_event(
                Some(session_id),
                None,
                "error",
                "BROWSER_RESTART",
                format!("ok=false step=cdp port={port}"),
            );
            return None;
        }
        if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
            let mut process = process;
            process.close();
            return None;
        }
        browser::write_marker(&handle);
        self.install_browser(run_id, BrowserInstance::Owned(process));
        match CdpSession::connect(port, platform).await {
            Ok(session) => {
                if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
                    self.close_browser_for_run(run_id);
                    return None;
                }
                self.log_event(
                    Some(session_id),
                    None,
                    "info",
                    "BROWSER_RESTART",
                    format!("ok=true port={port}"),
                );
                Some(session)
            }
            Err(_) => {
                self.log_event(
                    Some(session_id),
                    None,
                    "error",
                    "BROWSER_RESTART",
                    format!("ok=false step=connect port={port}"),
                );
                None
            }
        }
    }

    /// 连 CDP：先重试 MAX_RECONNECT_FAILURES 次，仍失败才重启浏览器（默认不重启）。
    async fn open_session(
        &self,
        platform: Platform,
        port: &mut u16,
        session_id: &str,
        run_id: u64,
    ) -> Option<CdpSession> {
        for _ in 0..MAX_RECONNECT_FAILURES {
            if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
                return None;
            }
            match CdpSession::connect(*port, platform).await {
                Ok(session) => {
                    let mut state = lock_state(&self.state);
                    if state.run_id == run_id {
                        state.active_target_id = session.page_id().to_string();
                    }
                    return Some(session);
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(700)).await,
            }
        }
        if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
            return None;
        }
        self.log_event(
            Some(session_id),
            None,
            "warn",
            "CDP_UNAVAILABLE",
            format!("connect_failures={} port={}", MAX_RECONNECT_FAILURES, port),
        );
        let session = self.restart_browser(platform, session_id, run_id).await?;
        if let Some(new_port) = self.browser_port_for_run(run_id) {
            *port = new_port;
        }
        {
            let mut state = lock_state(&self.state);
            if state.run_id == run_id {
                state.active_target_id = session.page_id().to_string();
            }
        }
        Some(session)
    }

    /// 从当前页面批量抓候选链接入队，写 `CANDIDATES n=… sample=…`（URL 自动剥离 query 参数防令牌写盘）。
    /// 返回 `Err(())` 表示门禁终止或会话已停止，调用方不得继续导航兜底页。
    async fn fill_candidate_queue(
        self: &Arc<Self>,
        app: &AppHandle,
        cdp: &mut CdpSession,
        adapter: &'static dyn PlatformAdapter,
        platform: Platform,
        queue: &mut CandidateQueue,
        session_id: &str,
        run_id: u64,
    ) -> Result<usize, ()> {
        // Feed/补货阶段先做一次只读页面状态探针，验证码/风控或登录墙立即停机。
        let gate = LoginGate { engine: self, app, adapter, run_id, session_id };
        let value = gate.read(cdp, adapter.candidate_script()).await?;
        let added = queue.push_candidates(parse_candidates(&value, platform));
        let sample = queue
            .sample(3)
            .into_iter()
            .map(|url| sanitize_url_for_storage(&url))
            .collect::<Vec<_>>()
            .join(" ");
        self.log_event(
            Some(session_id),
            Some(ChannelType::Cdp),
            "info",
            "CANDIDATES",
            format!(
                "platform={} n={} queue={} sample={}",
                platform.as_str(),
                added,
                queue.remaining(),
                sample
            ),
        );
        Ok(added)
    }

    /// 记录一次 URL 失败：连败 2 次拉黑并写 `URL_BLACKLIST`，同时落一条 `ROUND`。
    fn record_url_failure(
        &self,
        queue: &mut CandidateQueue,
        target: &QueuedCandidate,
        session_id: &str,
        rounds: &mut u64,
        failed_urls: &mut u32,
    ) {
        *failed_urls = failed_urls.saturating_add(1);
        let safe_url = sanitize_url_for_storage(&target.url);
        match queue.record_failure(&target.id) {
            FailureOutcome::Retry(count) => self.log_event(
                Some(session_id),
                Some(ChannelType::Cdp),
                "warn",
                "URL_FAILED",
                format!(
                    "url={} id={} count={} queue={}",
                    safe_url,
                    target.id,
                    count,
                    queue.remaining()
                ),
            ),
            FailureOutcome::Blacklisted(count) => self.log_event(
                Some(session_id),
                Some(ChannelType::Cdp),
                "warn",
                "URL_BLACKLIST",
                format!(
                    "url={} id={} failures={} blacklist={}",
                    safe_url,
                    target.id,
                    count,
                    queue.blacklist_len()
                ),
            ),
        }
        *rounds = rounds.saturating_add(1);
        let (items, _) = {
            let mut state = lock_state(&self.state);
            state.round_index = *rounds;
            state.failed_urls = *failed_urls;
            state.waiting_for_browser = false;
            (state.items.len(), state.phase)
        };
        self.log_event(
            Some(session_id),
            Some(ChannelType::Cdp),
            "warn",
            "ROUND",
            format!(
                "n={} url={} items={} queue={} failed={}",
                rounds,
                safe_url,
                items,
                queue.remaining(),
                failed_urls
            ),
        );
    }

    /// 在一条视频页上停留采样：页面健康检查 + 累计观看时长，最长 page_interval 秒。
    async fn dwell_on_video(
        self: &Arc<Self>,
        app: &AppHandle,
        cdp: &mut CdpSession,
        expected_id: &str,
        session_id: &str,
        extract_script: &str,
        platform: Platform,
        config: &VideoConfig,
        run_id: u64,
    ) -> DwellOutcome {
        let dwell_seconds = config.page_interval_seconds.clamp(15, 180);
        let sample_seconds = config.sample_interval_seconds.clamp(1, 5);
        let started = Instant::now();
        let mut last_facts: Option<PageFacts> = None;
        let mut last_persist = Instant::now();
        loop {
            tokio::time::sleep(Duration::from_secs(sample_seconds)).await;
            if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
                return DwellOutcome::Aborted;
            }
            let gate = LoginGate { engine: self, app, adapter: adapter_for(platform), run_id, session_id };
            let href = cdp.current_url().await;
            if !href.is_empty() && !page_matches_target(&href, platform, expected_id) {
                // 先仲裁是否跳转到风控或登录页，禁止将风控重定向归类成普通 TargetLost。
                if gate.probe_access(cdp).await.is_err() {
                    return DwellOutcome::Aborted;
                }
                self.log_event(
                    Some(session_id),
                    Some(ChannelType::Cdp),
                    "warn",
                    "TARGET_HEALTH",
                    format!(
                        "url={} expect={} ok=false action=next_candidate",
                        sanitize_url_for_storage(&href),
                        expected_id
                    ),
                );
                return DwellOutcome::TargetLost;
            }
            let value = match gate.read(cdp, extract_script).await {
                Ok(value) => value,
                Err(()) => return DwellOutcome::Aborted,
            };
            {
                if let Ok((facts, _unknown)) = normalize_value(&value, platform, 1.0) {
                    let ended = facts
                        .duration_seconds
                        .map(|duration| duration > 0 && facts.position_seconds + 1 >= duration)
                        .unwrap_or(false)
                        && !facts.playing;
                    {
                        let mut state = lock_state(&self.state);
                        merge_facts(&mut state.items, &facts, now_seconds());
                        if let Some(url) = facts.canonical_url.clone() {
                            state.current_url = url;
                        }
                        state.foreground_title = facts.title.clone();
                        state.waiting_for_browser = false;
                    }
                    last_facts = Some(facts);
                    // 每 30 秒把边看边攒的观看时长增量落盘。
                    if last_persist.elapsed() >= Duration::from_secs(30) {
                        last_persist = Instant::now();
                        self.persist_runtime_session();
                    }
                    if ended {
                        return DwellOutcome::Finished(last_facts.take());
                    }
                }
            }
            if started.elapsed() >= Duration::from_secs(dwell_seconds) {
                return DwellOutcome::Finished(last_facts.take());
            }
        }
    }

    async fn run(self: Arc<Self>, app: AppHandle, port: u16, run_id: u64) {
        let platform = self.snapshot().provider;
        let platform = Platform::parse(&platform).unwrap_or(Platform::Bilibili);
        let adapter = adapter_for(platform);
        let (session_id, account_id, active_profile) = {
            let state = lock_state(&self.state);
            let profile = if !state.profile_dir.as_os_str().is_empty() {
                state.profile_dir.clone()
            } else {
                browser::profile_dir()
            };
            (state.session_id.clone(), state.account_id.clone(), profile)
        };
        let mut last_emit = Instant::now() - Duration::from_millis(SNAPSHOT_THROTTLE_MS);

        // P0：仅清理同 profile 占用的多余浏览器实例，外部未知浏览器只报冲突绝不盲杀。
        if self
            .enforce_single_profile_browser(port, &active_profile, &session_id)
            .await
            > 0
        {
            tokio::time::sleep(Duration::from_millis(600)).await;
        }

        let mut port = port;
        let mut session = match self.open_session(platform, &mut port, &session_id, run_id).await {
            Some(session) => session,
            None => {
                if !self.stop.load(Ordering::SeqCst) && self.run_id.load(Ordering::SeqCst) == run_id {
                    self.terminate_run_with_reason(
                        &app,
                        run_id,
                        StopReason::BrowserUnavailable,
                        "CDP_UNAVAILABLE",
                        "小狗专用浏览器调试接口连不上（重连 3 次、重启浏览器也没成功），本轮已停止。",
                        false,
                    );
                }
                return;
            }
        };

        // 初始候选：先回推荐流 / 首页，批量抓链接（之后只直接导航，不再点击卡片）。
        let _ = session.navigate(adapter.feed_url()).await;
        let gate = LoginGate { engine: &self, app: &app, adapter, run_id, session_id: &session_id };
        if gate.read(&mut session, "null").await.is_err() { return; }
        let mut queue = CandidateQueue::new();
        let mut rounds: u64 = 0;
        let mut collected_rounds: u32 = 0;
        let mut failed_urls: u32 = 0;
        let mut empty_fills: u32 = 0;
        let mut cdp_failures = 0u32;
        let mut last_housekeeping_at = now_seconds();
        let mut last_progress_at = now_seconds();
        let mut stall_logged = false;
        let mut commented_urls: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        // T-62：每条视频只上报一次情绪输入信号（由前端 PetMood 内核推断表情）。
        let mut mood_input_urls: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut last_comment_at = 0u64;
        let mut comment_count = 0u32;
        let mut last_skip_reason: Option<String> = None;
        let mut login_risk_logged = false;

        loop {
            if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
                break;
            }
            let config = self.config();
            let (phase, started_at, item_count) = {
                let mut state = lock_state(&self.state);
                (state.phase, state.started_at, state.items.len())
            };
            if !matches!(
                phase,
                Phase::Collecting | Phase::AwaitingLogin | Phase::UserTakeover
            ) {
                break;
            }
            if !self.browser_alive_for_run(run_id) {
                self.terminate_run_with_reason(
                    &app,
                    run_id,
                    StopReason::BrowserClosed,
                    "BROWSER_CLOSED",
                    "小狗浏览器已关闭，已停止本轮并保留已采集内容。",
                    false,
                );
                break;
            }
            if now_seconds().saturating_sub(started_at) >= config.max_minutes.saturating_mul(60) {
                self.finish_run(&app, run_id, StopReason::DurationLimit, true);
                break;
            }
            if item_count >= config.max_items as usize {
                self.finish_run(&app, run_id, StopReason::ItemLimit, true);
                break;
            }

            let now = now_seconds();
            // 停滞看门狗：只记一笔 + 让补货逻辑重新抓候选，不清空队列
            // （清空会丢掉本轮已采集合与黑名单，导致 ROUND 计数回退）。
            if now.saturating_sub(last_progress_at) >= 30 && !stall_logged {
                stall_logged = true;
                let url = sanitize_url_for_storage(&self.snapshot().current_url);
                self.log_event(
                    Some(&session_id),
                    None,
                    "warn",
                    "STALL_WATCH",
                    format!(
                        "no_progress_for={}s url={} queue={} action=refill",
                        now.saturating_sub(last_progress_at),
                        url,
                        queue.remaining()
                    ),
                );
            }
            // A1：每 10s 一次同 profile 单实例体检；绝不盲杀其它 profile 或外部浏览器。
            if now.saturating_sub(last_housekeeping_at) >= 10 {
                last_housekeeping_at = now;
                let _ = self
                    .enforce_single_profile_browser(port, &active_profile, &session_id)
                    .await;
            }

            // CDP 坏了先重连；重连 3 次仍失败才重启浏览器（restart 里会重建队列）。
            if cdp_failures >= MAX_CDP_FAILURES {
                cdp_failures = 0;
                self.log_event(
                    Some(&session_id),
                    None,
                    "warn",
                    "CDP_RECOVER",
                    format!("port={} action=reconnect", port),
                );
                match self.open_session(platform, &mut port, &session_id, run_id).await {
                    Some(next) => {
                        session = next;
                        // 重启 / 重连后必须重建候选队列。
                        queue = CandidateQueue::new();
                        let _ = session.navigate(adapter.feed_url()).await;
                        tokio::time::sleep(Duration::from_millis(1500)).await;
                        if self
                            .fill_candidate_queue(
                                &app,
                                &mut session,
                                adapter,
                                platform,
                                &mut queue,
                                &session_id,
                                run_id,
                            )
                            .await
                            .is_err()
                        {
                            break;
                        }
                        continue;
                    }
                    None => {
                        if !self.stop.load(Ordering::SeqCst)
                            && self.run_id.load(Ordering::SeqCst) == run_id
                        {
                            self.terminate_run_with_reason(
                                &app,
                                run_id,
                                StopReason::BrowserUnavailable,
                                "CDP_UNAVAILABLE",
                                "小狗专用浏览器调试接口连不上，本轮已停止。",
                                true,
                            );
                        }
                        break;
                    }
                }
            }

            // 队列见底就补货；补不到就回热门/排行榜兜底。
            if queue.remaining() < REFILL_THRESHOLD {
                if self
                    .fill_candidate_queue(
                        &app,
                        &mut session,
                        adapter,
                        platform,
                        &mut queue,
                        &session_id,
                        run_id,
                    )
                    .await
                    .is_err()
                {
                    break;
                }
                if !gate.active() { break; }
                if queue.remaining() == 0 {
                    // 抖音虚拟列表只允许一次受控小步滚动；脚本自身校验域名/Feed 路径，
                    // Rust 侧再校验当前 URL，避免前台已切换时触发滚动。
                    if platform == Platform::Douyin {
                        let current = session.current_url().await;
                        if platform.matches_url(&current) && !is_video_page(&current, platform) {
                            if let Some(script) = adapter.candidate_nudge_script() {
                                if gate.read(&mut session, script).await.is_err() { break; }
                                tokio::time::sleep(Duration::from_millis(350)).await;
                                if self
                                    .fill_candidate_queue(
                                        &app,
                                        &mut session,
                                        adapter,
                                        platform,
                                        &mut queue,
                                        &session_id,
                                        run_id,
                                    )
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                        }
                    }
                }
                if queue.remaining() == 0 {
                    for fallback in fallback_candidate_pages(platform) {
                        if !self.comment_run_active(run_id) { break; }
                        if !is_safe_fallback_url(fallback, platform) {
                            continue;
                        }
                        if session.navigate(fallback).await.is_err() {
                            cdp_failures = cdp_failures.saturating_add(1);
                            continue;
                        }
                        tokio::time::sleep(Duration::from_millis(1600)).await;
                        if self
                            .fill_candidate_queue(
                                &app,
                                &mut session,
                                adapter,
                                platform,
                                &mut queue,
                                &session_id,
                                run_id,
                            )
                            .await
                            .is_err()
                        {
                            break;
                        }
                        if !gate.active() { break; }
                        if queue.remaining() >= REFILL_THRESHOLD {
                            break;
                        }
                    }
                    if !gate.active() { break; }
                    if queue.remaining() == 0 {
                        empty_fills = empty_fills.saturating_add(1);
                        let url = sanitize_url_for_storage(&session.current_url().await);
                        self.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "warn",
                            "CANDIDATES_EMPTY",
                            format!("fills={} url={}", empty_fills, url),
                        );
                        // 弱通道：只读前台窗口标题，让面板显示「在等浏览器」。
                        if let Some((title, process)) = foreground_title_process() {
                            let mut state = lock_state(&self.state);
                            if state.run_id == run_id {
                                state.foreground_title = title;
                                state.foreground_process = process;
                                state.waiting_for_browser = true;
                            }
                        }
                        if empty_fills >= 3 {
                            self.terminate_run_with_reason(
                                &app,
                                run_id,
                                StopReason::NoCandidates,
                                "NO_CANDIDATES",
                                "连续 3 次抓不到候选视频链接（页面结构可能变了），本轮已停止。",
                                false,
                            );
                            break;
                        }
                        tokio::time::sleep(Duration::from_secs(3)).await;
                        continue;
                    }
                    empty_fills = 0;
                }
            }

            let Some(target) = queue.next_candidate() else {
                tokio::time::sleep(Duration::from_millis(300)).await;
                continue;
            };
            let safe_target_url = sanitize_url_for_storage(&target.url);
            if !is_safe_navigation_url(&target.url, platform, &target.id) {
                self.log_event(
                    Some(&session_id),
                    Some(ChannelType::Cdp),
                    "warn",
                    "TARGET_BLOCKED",
                    format!("url={} id={} reason=unsafe_navigation_url", safe_target_url, target.id),
                );
                self.record_url_failure(
                    &mut queue,
                    &target,
                    &session_id,
                    &mut rounds,
                    &mut failed_urls,
                );
                continue;
            }
            self.log_event(
                Some(&session_id),
                Some(ChannelType::Cdp),
                "info",
                "NAV_ATTEMPT",
                format!(
                    "url={} id={} queue={}",
                    safe_target_url,
                    target.id,
                    queue.remaining()
                ),
            );
            let mut nav_error = false;
            if session.navigate(&target.url).await.is_err() {
                nav_error = true;
                cdp_failures = cdp_failures.saturating_add(1);
            }
            if !nav_error && gate.read(&mut session, "null").await.is_err() { break; }
            let ready = if nav_error {
                None
            } else {
                wait_page_ready(&mut session, &target.id).await
            };
            let probe = match ready {
                Some(probe) => probe,
                None => {
                    if nav_error {
                        self.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "warn",
                            "NAV_FAILED",
                            format!("url={} reason=cdp_navigate_error", safe_target_url),
                        );
                    } else {
                        if gate.probe_access(&mut session).await.is_err() {
                            break;
                        }
                        let href = session.current_url().await;
                        let title = session
                            .evaluate("document.title", EVALUATE_TIMEOUT)
                            .await
                            .ok()
                            .and_then(|value| value.as_str().map(str::to_string))
                            .unwrap_or_default();
                        // 视频页被重定向到登录页时不要计成「URL 失败」，先进入等待登录。
                        if href.contains("passport.bilibili.com") || title.contains("登录") {
                            {
                                let mut state = lock_state(&self.state);
                                if state.run_id != run_id {
                                    break;
                                }
                                let mut diagnostics = 0;
                                try_transition(
                                    &mut state.phase,
                                    Phase::AwaitingLogin,
                                    &mut diagnostics,
                                );
                                state.error_code = Some("LOGIN_REQUIRED".to_string());
                                state.error_message =
                                    Some("请在小狗专用窗口登录一次。".to_string());
                            }
                            self.log_event(
                                Some(&session_id),
                                Some(ChannelType::Cdp),
                                "warn",
                                "LOGIN_REQUIRED",
                                format!("url={} action=wait_login", sanitize_url_for_storage(&href)),
                            );
                            queue.requeue(target.clone());
                            tokio::time::sleep(Duration::from_secs(5)).await;
                            continue;
                        }
                        self.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "warn",
                            "NAV_TIMEOUT",
                            format!(
                                "url={} expect={} actual={} title={} wait={}s",
                                safe_target_url,
                                target.id,
                                sanitize_url_for_storage(&href),
                                title,
                                PAGE_READY_WAIT_SECONDS
                            ),
                        );
                    }
                    self.record_url_failure(
                        &mut queue,
                        &target,
                        &session_id,
                        &mut rounds,
                        &mut failed_urls,
                    );
                    continue;
                }
            };
            cdp_failures = 0;

            // 小红书图片是懒加载：导航后先触发滚动、等图片 src 稳定，再抽取。
            let mut xhs_media = XhsMediaState::Ready;
            if platform == Platform::Xiaohongshu {
                xhs_media = prime_xhs_media(&mut session).await;
            }

            // 页面关键信息就绪 → 取事实（标题/时长/作者/互动）。
            // 刚到位时 video 元数据可能还没来（duration=0 会被误判成「短且无作者」），
            // 因此对可重试的伪条目判定最多再试 3 次（约 2 秒）。
            let mut facts: Option<PageFacts> = None;
            for attempt in 0..3u32 {
                match gate.read(&mut session, adapter.extract_script()).await {
                    Ok(value) => match normalize_value(&value, platform, 1.0) {
                        Ok((candidate, _unknown)) => {
                            let retryable = candidate.filtered
                                && matches!(
                                    candidate.filter_reason.as_deref(),
                                    Some("short_without_author") | Some("empty_title")
                                );
                            facts = Some(candidate);
                            if !retryable {
                                break;
                            }
                        }
                        Err(issue) => {
                            self.log_event(
                                Some(&session_id),
                                Some(ChannelType::Cdp),
                                "warn",
                                "EXTRACT_FAILED",
                                format!("url={} issue={} attempt={}", safe_target_url, issue, attempt),
                            );
                        }
                    },
                    Err(_) => {
                        cdp_failures = cdp_failures.saturating_add(1);
                        self.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "warn",
                            "EXTRACT_FAILED",
                            format!(
                                "url={} issue=cdp_evaluate attempt={}",
                                safe_target_url, attempt
                            ),
                        );
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(800)).await;
            }
            if !gate.active() { break; }
            let facts = facts;
            let Some(facts) = facts else {
                self.record_url_failure(
                    &mut queue,
                    &target,
                    &session_id,
                    &mut rounds,
                    &mut failed_urls,
                );
                continue;
            };

            // 小红书登录判定：用三级探针覆盖 extract 的粗判，避免「已登录仍报登录墙」。
            if platform == Platform::Xiaohongshu && facts.image_urls.is_empty() {
                self.log_event(
                    Some(&session_id),
                    Some(ChannelType::Cdp),
                    "warn",
                    "XHS_EXTRACT_MISS",
                    format!(
                        "field=image_urls url={} reason={}",
                        safe_target_url,
                        xhs_media.reason()
                    ),
                );
            }

            // 页面分类：风控直接停；登录墙进入等待登录；视频页（含平台适配器判成 Feed 的详情页）继续采集。
            match adapter.classify_page(&facts) {
                PageKind::RiskControl => {
                    self.terminate_run_with_reason(
                        &app,
                        run_id,
                        StopReason::RiskControl,
                        "RISK_CONTROL",
                        login::RISK_MESSAGE,
                        false,
                    );
                    break;
                }
                PageKind::Login => {
                    {
                        let mut state = lock_state(&self.state);
                        if state.run_id != run_id {
                            break;
                        }
                        let mut diagnostics = 0;
                        try_transition(&mut state.phase, Phase::AwaitingLogin, &mut diagnostics);
                        state.error_code = Some("LOGIN_REQUIRED".to_string());
                        state.error_message = Some("请在小狗专用窗口登录一次。".to_string());
                    }
                    self.log_event(
                        Some(&session_id),
                        Some(ChannelType::Cdp),
                        "warn",
                        "LOGIN_REQUIRED",
                        format!("url={} action=wait_login", safe_target_url),
                    );
                    queue.requeue(target.clone());
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    continue;
                }
                PageKind::Feed | PageKind::Other => {
                    // 注意：适配器的 classify 会把「平台域名 + 详情页」也归到 Feed，
                    // 这里必须再用 is_video_page 复核一遍，否则视频页会被当成首页丢掉。
                    let canonical = facts.canonical_url.clone().unwrap_or_default();
                    if !is_video_page(&canonical, platform) {
                        self.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "warn",
                            "TARGET_HEALTH",
                            format!(
                                "url={} expect={} ok=false action=next_candidate",
                                sanitize_url_for_storage(&canonical),
                                target.id
                            ),
                        );
                        self.record_url_failure(
                            &mut queue,
                            &target,
                            &session_id,
                            &mut rounds,
                            &mut failed_urls,
                        );
                        continue;
                    }
                }
            }

            // 采集：合并到条目列表（同 itemKey 只更新，不重复）。
            let mut collect_ok = false;
            {
                let mut state = lock_state(&self.state);
                state.foreground_title = facts.title.clone();
                state.foreground_process.clear();
                state.waiting_for_browser = false;
                if let Some(url) = facts.canonical_url.clone() {
                    state.current_url = url;
                }
                match merge_facts(&mut state.items, &facts, now) {
                    MergeOutcome::Filtered => {
                        state.filtered_count = state.filtered_count.saturating_add(1);
                        self.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "info",
                            "ITEM_DISCARDED",
                            format!(
                                "{} | reason={} | url={}",
                                facts.title,
                                facts
                                    .filter_reason
                                    .clone()
                                    .unwrap_or_else(|| "not_video_page".to_string()),
                                sanitize_url_for_storage(
                                    facts.canonical_url.as_deref().unwrap_or("")
                                )
                            ),
                        );
                    }
                    MergeOutcome::New | MergeOutcome::Updated => {
                        collect_ok = true;
                        collected_rounds = collected_rounds.saturating_add(1);
                        state.collected_rounds = collected_rounds;
                        state.collected_ids.insert(target.id.clone());
                        state.steps = state.steps.saturating_add(1);
                        state.last_action_at = Some(now);
                    }
                    MergeOutcome::Ignored => {}
                }
                if state.items.len() > config.max_items as usize {
                    state.items.truncate(config.max_items as usize);
                }
                if state.phase == Phase::AwaitingLogin && collect_ok {
                    let mut diagnostics = 0;
                    try_transition(&mut state.phase, Phase::Collecting, &mut diagnostics);
                    state.error_code = None;
                    state.error_message = None;
                }
            }
            if collect_ok {
                queue.mark_collected(&target.id);
                self.log_event(
                    Some(&session_id),
                    Some(ChannelType::Cdp),
                    "info",
                    "ITEM_COLLECTED",
                    format!(
                        "url={} id={} title={}",
                        sanitize_url_for_storage(
                            facts.canonical_url.as_deref().unwrap_or(&target.url)
                        ),
                        target.id,
                        facts.title
                    ),
                );
                self.record_channel_success(now, run_id);
                self.persist_runtime_session();
                last_progress_at = now_seconds();
                stall_logged = false;
            } else {
                // 被过滤成伪条目：不算成功，换下一条。
                self.record_url_failure(
                    &mut queue,
                    &target,
                    &session_id,
                    &mut rounds,
                    &mut failed_urls,
                );
                continue;
            }

            // 停留看视频（同时做 TARGET_HEALTH 自愈检查）。
            let dwell = self
                .dwell_on_video(
                    &app,
                    &mut session,
                    &target.id,
                    &session_id,
                    adapter.extract_script(),
                    platform,
                    &config,
                    run_id,
                )
                .await;
            let final_facts = match dwell {
                DwellOutcome::Aborted => break,
                DwellOutcome::TargetLost => {
                    // 页面回退/跳走：失败计数 +1，下一轮直接用队列里没采过的下一条。
                    self.record_url_failure(
                        &mut queue,
                        &target,
                        &session_id,
                        &mut rounds,
                        &mut failed_urls,
                    );
                    self.record_channel_failure(FailureReason::LeftRecommendFeed, now_seconds(), run_id);
                    continue;
                }
                DwellOutcome::Finished(facts) => facts,
            };

            // 本轮完成：写 ROUND（标题、已采数、剩余队列、失败数）。
            rounds = rounds.saturating_add(1);
            {
                let mut state = lock_state(&self.state);
                state.round_index = rounds;
                state.collected_rounds = collected_rounds;
                state.failed_urls = failed_urls;
            }
            let title = final_facts
                .as_ref()
                .map(|facts| facts.title.clone())
                .unwrap_or_else(|| probe.title.clone());
            let collected_distinct = {
                let mut state = lock_state(&self.state);
                state.collected_ids.len()
            };
            last_progress_at = now_seconds();
            stall_logged = false;
            self.log_event(
                Some(&session_id),
                Some(ChannelType::Cdp),
                "info",
                "ROUND",
                format!(
                    "n={} url={} title={} items={} queue={} failed={}",
                    rounds,
                    sanitize_url_for_storage(&probe.href),
                    title,
                    collected_distinct,
                    queue.remaining(),
                    failed_urls
                ),
            );

            // 评论：只有当本轮获批实发且未被撤销时才执行真实评论，否则严格停留在预演或跳过。
            // 小红书本期只读采集，不做评论（需求明确不做评论/点赞）。
            if let Some(facts) = final_facts {
                let url = facts.canonical_url.clone().unwrap_or_default();
                let safe_url = sanitize_url_for_storage(&url);
                let dry_run = !self.live_comment_permitted(run_id, platform, account_id.as_deref());
                let is_login_or_risk = facts.hints.login_visible
                    || facts.hints.captcha_visible
                    || facts.hints.risk_banner;
                self.log_event(
                    Some(&session_id),
                    Some(ChannelType::Cdp),
                    "info",
                    "COMMENT_EVAL",
                    format!(
                        "url={} auto={} dry={} watched_ms={} login={} risk={}",
                        safe_url,
                        config.auto_comment,
                        dry_run,
                        facts.position_seconds.saturating_mul(1000),
                        facts.hints.login_visible,
                        facts.hints.captcha_visible || facts.hints.risk_banner
                    ),
                );
                if is_login_or_risk {
                    if facts.hints.captcha_visible || facts.hints.risk_banner {
                        self.terminate_run_with_reason(
                            &app,
                            run_id,
                            StopReason::RiskControl,
                            "RISK_CONTROL",
                            login::RISK_MESSAGE,
                            false,
                        );
                        break;
                    }
                    if !login_risk_logged {
                        login_risk_logged = true;
                        self.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "warn",
                            "COMMENT_SKIPPED",
                            format!("url={} reason=login_or_risk", safe_url),
                        );
                    }
                } else if url.contains("/video/") || platform == Platform::Xiaohongshu {
                    // 小红书图文没有播放进度：按停留一个采样间隔算「读完」；视频仍按播放秒数。
                    let watched_ms = if platform == Platform::Xiaohongshu {
                        config.page_interval_seconds.max(8).saturating_mul(1000)
                    } else {
                        facts.position_seconds.saturating_mul(1000)
                    };
                    // T-62：看够 8s 后把标题/描述/标签（不含评论文本）作为情绪信号发给桌宠；
                    // 只做展示情绪联动，不进入任何工具或权限通道。
                    if watched_ms >= 8_000 && mood_input_urls.insert(safe_url.clone()) {
                        let _ = app.emit(
                            "video-content-mood-input",
                            serde_json::json!({
                                "sessionId": session_id,
                                "url": safe_url,
                                "itemKey": facts.item_key.clone(),
                                "title": facts.title.clone(),
                                "description": facts.description.clone(),
                                "tags": facts.tags.clone(),
                                "at": now_unix_ms(),
                            }),
                        );
                    }
                    let allowed = config.auto_comment
                        && comment_count < 10
                        && watched_ms >= 8_000
                        && !commented_urls.contains(&safe_url)
                        && (last_comment_at == 0
                            || now_seconds().saturating_sub(last_comment_at) >= 180);
                    if allowed {
                        commented_urls.insert(safe_url.clone());
                        last_comment_at = now_seconds();
                        comment_count = comment_count.saturating_add(1);
                        let bound_target_id = session.page_id().to_string();
                        let bound_doc_id = if !dry_run {
                            Self::read_doc_id(&mut session).await.unwrap_or_default()
                        } else {
                            String::new()
                        };
                        let mut comment_done = self.spawn_auto_comment(
                            app.clone(),
                            facts,
                            run_id,
                            dry_run,
                            bound_target_id,
                            bound_doc_id,
                        );
                        // 非预演的真实评论会在同一标签页操作并回读：必须等它完成（或收到停止/超时）
                        // 后才允许继续跳转下一条视频，超时则立即取消评论子任务，避免跨页错读。
                        if !dry_run {
                            match wait_for_comment_signal_with_deadline(
                                &self.stop,
                                &self.run_id,
                                run_id,
                                &mut comment_done,
                                &self.stop_notify,
                                COMMENT_TOTAL_DEADLINE,
                            )
                            .await
                            {
                                CommentWaitOutcome::Completed => {}
                                CommentWaitOutcome::Aborted => {
                                    self.cancel_comment_task(Some(run_id));
                                    break;
                                }
                                CommentWaitOutcome::TimedOut => {
                                    self.cancel_comment_task(Some(run_id));
                                    if !self.comment_run_active(run_id) {
                                        break;
                                    }
                                    self.log_event(
                                        Some(&session_id),
                                        Some(ChannelType::Cdp),
                                        "warn",
                                        "COMMENT_TIMEOUT",
                                        format!("url={} timeout={}s", safe_url, COMMENT_TOTAL_DEADLINE.as_secs()),
                                    );
                                }
                            }
                        }
                    } else {
                        let reason = if !config.auto_comment {
                            "disabled"
                        } else if comment_count >= 10 {
                            "session_limit"
                        } else if watched_ms < 8_000 {
                            "not_watched_enough"
                        } else if commented_urls.contains(&url) {
                            "duplicate"
                        } else {
                            "interval"
                        };
                        if last_skip_reason.as_deref() != Some(reason) {
                            last_skip_reason = Some(reason.to_string());
                            self.log_event(
                                Some(&session_id),
                                Some(ChannelType::Cdp),
                                "info",
                                "COMMENT_SKIPPED",
                                format!("url={} reason={}", url, reason),
                            );
                        }
                    }
                }
            }

            if last_emit.elapsed() >= Duration::from_millis(SNAPSHOT_THROTTLE_MS) {
                last_emit = Instant::now();
                let snapshot = self.snapshot();
                let _ = app.emit("video-session-updated", snapshot);
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }

        // 兜底收尾：仅当本代仍未终结且未被 stop/换代覆盖时收尾，绝不误杀新会话。
        self.finish_run_if_collecting(&app, run_id, StopReason::Crash, true);
    }

    /// 当前视频口味（面板展示 / 聊天技能读取）。
    pub fn taste_profile(&self) -> UserProfile {
        self.store.profile()
    }

    /// 当前聊天模型配置（草稿/感悟生成用；没有就是没接模型）。
    /// 当前专用浏览器调试端口（16. 小红书填充创作中心用）；0 表示未启动。
    pub fn cdp_port(&self) -> u16 {
        let state = lock_state(&self.state);
        state.cdp_port
    }

    /// 小红书登录态（known, ok, nickname）。
    pub fn xhs_login_status(&self) -> (bool, bool, String) {
        let state = lock_state(&self.state);
        (
            state.xhs_login_known,
            state.xhs_login_ok,
            state.xhs_login_name.clone(),
        )
    }

    pub fn comment_model_config(&self) -> Option<VideoCommentModelConfig> {
        let state = lock_state(&self.state);
        state.comment_model.clone()
    }

    /// 取用于总结的笔记条目：指定会话优先；为空则取最近一轮有内容的会话。
    pub fn draft_items(&self, session_ids: &[String]) -> Vec<ContentItem> {
        let mut items: Vec<ContentItem> = Vec::new();
        if session_ids.is_empty() {
            for summary in self.store.list_sessions(10) {
                if summary.item_count == 0 {
                    continue;
                }
                if let Some(session) = self.store.get_session(&summary.session_id) {
                    items = session.items;
                    break;
                }
            }
        } else {
            for session_id in session_ids {
                if let Some(session) = self.store.get_session(session_id) {
                    items.extend(session.items);
                }
            }
        }
        items
    }

    /// 供其它子模块写诊断日志。
    pub fn log_diagnostic(&self, level: &str, code: &str, message: impl Into<String>) {
        self.log_event(None, None, level, code, message);
    }

    /// 聊天里说一句话 → 解析成口味调整并落库；解析失败返回 TASTE_UNCLEAR（由调用方反问）。
    pub fn apply_taste_text(&self, text: &str) -> VideoResult<super::taste::TasteReport> {
        let parsed = super::taste::parse_taste_intent(text);
        self.log_event(
            None,
            None,
            "info",
            "TASTE_PARSE",
            format!(
                "raw={} positive={:?} negative={:?} reset={}",
                text.chars().take(60).collect::<String>(),
                parsed
                    .as_ref()
                    .map(|item| item.add_positive.clone())
                    .unwrap_or_default(),
                parsed
                    .as_ref()
                    .map(|item| item.add_negative.clone())
                    .unwrap_or_default(),
                parsed.as_ref().map(|item| item.reset).unwrap_or(false)
            ),
        );
        let Some(intent) = parsed else {
            return Err(VideoError::new(
                "TASTE_UNCLEAR",
                super::taste::clarify_reply(),
            ));
        };
        let mut profile = self.store.profile();
        let report = super::taste::apply_intent(&mut profile, &intent)
            .map_err(|message| VideoError::new("TASTE_UPDATE_FAILED", message))?;
        self.store.save_profile(&profile);
        self.log_event(
            None,
            None,
            "info",
            "TASTE_UPDATED",
            format!(
                "text={} moves={:?} positive={:?} negative={:?}",
                text.chars().take(60).collect::<String>(),
                report.moves,
                report.positive_tags,
                report.negative_tags
            ),
        );
        Ok(report)
    }

    /// 恢复默认口味（只清画像标签，不动平台/时长/自动评论等设置）。
    pub fn reset_taste(&self) -> UserProfile {
        let mut profile = self.store.profile();
        profile.positive_tags.clear();
        profile.negative_tags.clear();
        profile.sources.clear();
        profile.updated_at = now_seconds();
        self.store.save_profile(&profile);
        self.log_event(None, None, "info", "TASTE_RESET", "taste=default");
        profile
    }


/// 评论提交校验探针：穿透 Shadow DOM 读文档身份、登录/风控状态、编辑器存在与焦点、全部可见评论条目（含抖音 `[data-e2e="comment-item"]`）。
const COMMENT_SUBMIT_PROBE_JS: &str = r#"
(function () {
  var href = '';
  try {
    href = (typeof location === 'object' && location && location.href) ? String(location.href) : '';
  } catch (e) {}
  var timeOrigin = '';
  try {
    timeOrigin = (typeof performance === 'object' && performance && typeof performance.timeOrigin === 'number')
      ? String(Math.round(performance.timeOrigin))
      : '';
  } catch (e) {}
  var out = {
    docId: (href ? href.split('#')[0] : '') + '|' + timeOrigin,
    href: href,
    loggedIn: true,
    risk: false,
    nickname: '',
    editorFound: false,
    editorCount: 0,
    activeInEditor: false,
    editorText: '',
    replyCount: 0,
    totalItems: 0,
    firstReply: '',
    replyItems: []
  };
  function deepAll(selector) {
    var list = [];
    var roots = [];
    (function walk(root) {
      if (!root || roots.indexOf(root) >= 0) return;
      roots.push(root);
      try {
        var found = root.querySelectorAll ? root.querySelectorAll(selector) : [];
        for (var i = 0; i < found.length; i += 1) list.push(found[i]);
        var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (var j = 0; j < all.length; j += 1) if (all[j].shadowRoot) walk(all[j].shadowRoot);
      } catch (e) {}
    })(document);
    return list;
  }
  function visible(el) {
    if (!el) return false;
    try {
      var box = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!box || box.width <= 10 || box.height <= 10) return false;
      var style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      return !style || (style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0.05);
    } catch (e) { return false; }
  }
  var docText = '';
  try {
    docText = ((document && document.title) || '') + '\n' + ((document && document.body && document.body.innerText) || (document && document.innerText) || '');
  } catch (e) {}
  var riskSelectors = '.geetest_panel,.geetest_holder,.verify-wrap,#captcha_container,.captcha,[class*="captcha" i],[class*="slider" i],.slider-verify,[class*="verify-slider" i],[class*="sliderCaptcha" i],iframe[src*="captcha" i],iframe[src*="geetest" i],iframe[src*="verify" i],iframe[src*="risk" i],iframe[src*="slider" i]';
  out.risk = deepAll(riskSelectors).some(visible)
    || /(账号存在异常|访问频繁|操作过于频繁|异常访问|安全限制|网络存在风险|风控验证|安全验证|滑块验证|请完成验证|完成验证后继续|risk control|verify you are human|too many requests)/i.test(docText.slice(0, 4000));
  var loginWalls = deepAll('.login-panel, .login-guide, [data-e2e="login-button"], [class*="login-btn" i], .bili-header .header-login-entry, .login-btn').filter(visible);
  var selfControls = deepAll('a[href*="/user/self"], .header-entry-mini, .bili-avatar-img, [data-e2e="user-info"]').filter(visible);
  if (loginWalls.length > 0 && selfControls.length === 0) {
    out.loggedIn = false;
  }
  var nickNode = deepAll('[data-e2e="user-info"] [class*="name"], .header-entry-mini .nickname, a[href*="/user/self"]').filter(visible)[0] || null;
  if (nickNode) {
    out.nickname = (nickNode.innerText || nickNode.textContent || '').trim().slice(0, 48);
  }
  var editors = deepAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"]').filter(visible);
  out.editorCount = editors.length;
  out.editorFound = editors.length > 0;
  if (editors.length > 0) {
    var editor = editors[editors.length - 1];
    out.editorText = (editor.tagName === 'TEXTAREA' ? editor.value : (editor.innerText || editor.textContent || '')).trim();
    try {
      var ae = (document && document.activeElement) ? document.activeElement : null;
      out.activeInEditor = !!(ae && (ae === editor || (editor.contains && editor.contains(ae))));
    } catch (e) {}
  }
  var items = deepAll('[class*="reply-item"], [class*="comment-item"], [class*="replyItem"], li[class*="reply"], [data-e2e="comment-item"]').filter(function (el) {
    if (!visible(el)) return false;
    if (el.closest && el.closest('#comment-input-container, .comment-input-inner-container')) return false;
    return true;
  });
  out.replyCount = items.length;
  out.totalItems = items.length;
  for (var i = 0; i < items.length && out.replyItems.length < 50; i += 1) {
    var node = items[i];
    var itemText = (node.innerText || node.textContent || '').trim().slice(0, 320);
    if (!itemText) continue;
    var authorNode = node.querySelector ? node.querySelector('[data-e2e*="user"], [class*="user-name"], [class*="userName"], .user-name, a[href*="/user/"], a[href*="space.bilibili.com"]') : null;
    var timeNode = node.querySelector ? node.querySelector('[class*="time"], time, [class*="date"]') : null;
    var cid = '';
    try {
      cid = (node.getAttribute && (node.getAttribute('data-id') || node.getAttribute('data-comment-id') || node.getAttribute('data-reply-id'))) || node.id || '';
    } catch (e) {}
    var author = authorNode ? (authorNode.innerText || authorNode.textContent || '').trim().slice(0, 64) : '';
    var timeText = timeNode ? (timeNode.innerText || timeNode.textContent || '').trim().slice(0, 48) : '';
    var isSelf = !!(out.nickname && author && author.toLowerCase() === out.nickname.toLowerCase());
    out.replyItems.push({ index: i, text: itemText, commentId: cid, author: author, timeText: timeText, isSelf: isSelf });
  }
  if (out.replyItems.length > 0) {
    out.firstReply = out.replyItems[0].text.slice(0, 240);
  }
  return out;
})()
"#;

    async fn read_doc_id(cdp: &mut CdpSession) -> Option<String> {
        let script = "(function(){var h='';try{h=String(location.href||'').split('#')[0];}catch(e){}var t='';try{t=typeof performance==='object'&&performance&&typeof performance.timeOrigin==='number'?String(Math.round(performance.timeOrigin)):'';}catch(e){}return h+'|'+t;})()";
        cdp.evaluate(script, std::time::Duration::from_secs(3))
            .await
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
    }

    /// 找「发布/发送」按钮中心点（严格限定在当前绑定编辑器所属容器内），供 CDP 可信点击。
    async fn comment_submit_point(cdp: &mut CdpSession) -> Option<(f64, f64)> {
        let script = r#"
(function () {
  var roots = [];
  function deepAll(selector, rootNode) {
    var list = [];
    (function walk(root) {
      if (!root || roots.indexOf(root) >= 0) return;
      roots.push(root);
      try {
        var found = root.querySelectorAll ? root.querySelectorAll(selector) : [];
        for (var i = 0; i < found.length; i += 1) list.push(found[i]);
        var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (var j = 0; j < all.length; j += 1) if (all[j].shadowRoot) walk(all[j].shadowRoot);
      } catch (e) {}
    })(rootNode || document);
    return list;
  }
  function visible(el) {
    if (!el) return false;
    try {
      var box = el.getBoundingClientRect();
      if (box.width < 20 || box.height < 12) return false;
      var style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      return !style || (style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0.05);
    } catch (e) { return false; }
  }
  var editors = deepAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"]', document).filter(visible);
  var editor = editors.length > 0 ? editors[editors.length - 1] : null;
  if (!editor) return null;
  var scope = (editor.closest && editor.closest('#comment-input-container, .comment-input-inner-container, .reply-box-send, .reply-box, .comment-send, .comment-box, [class*="commentInput"], [class*="comment-input"], form')) || editor.parentElement;
  roots = [];
  var words = ['发布', '发送', '评论'];
  var best = null;
  var bestScore = -1;
  var buttons = deepAll('button, [role=button], .reply-send, [data-e2e="comment-post"], [data-e2e="comment-submit"], .commentInput-right-ct .jfGCpJo0, .commentInput-right-ct .wchsYBpK', scope);
  for (var i = 0; i < buttons.length; i += 1) {
    var node = buttons[i];
    if (!visible(node)) continue;
    var className = String(node.className || '');
    if (/bpx-player|sending-area|danmaku|player-|search/i.test(className)) continue;
    var label = (node.textContent || '').trim();
    var labelMatches = words.some(function (word) { return label.indexOf(word) >= 0 && label.length <= 8; });
    var sendClass = /reply-send|jfGCpJo0|wchsYBpK/i.test(className) || /^(comment-post|comment-submit)$/.test(node.getAttribute && node.getAttribute('data-e2e') || '');
    if (!labelMatches && !sendClass) continue;
    var score = (labelMatches ? 2 : 0) + (sendClass ? 3 : 0);
    if (score > bestScore) { bestScore = score; best = node; }
  }
  if (!best) return null;
  var rect = best.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
})()
"#;
        let value = cdp
            .evaluate(script, std::time::Duration::from_secs(5))
            .await
            .ok()?;
        let x = value.get("x").and_then(|item| item.as_f64())?;
        let y = value.get("y").and_then(|item| item.as_f64())?;
        Some((x, y))
    }

    /// 编辑器里是否还留着这条评论（还在草稿态）。
    async fn comment_editor_holds(cdp: &mut CdpSession, comment: &str) -> bool {
        let probe = cdp
            .evaluate(Self::COMMENT_SUBMIT_PROBE_JS, std::time::Duration::from_secs(5))
            .await
            .ok();
        probe
            .as_ref()
            .map(|value| {
                let text = value
                    .get("editorText")
                    .and_then(|item| item.as_str())
                    .unwrap_or("");
                comment_in_text(text, comment)
            })
            .unwrap_or(false)
    }

    /// 评论失败提示：气泡 + 面板提示都发；同类原因 60s 内只提示一次（不刷屏）。
    fn comment_failure_notice_for_run(
        &self,
        app: &AppHandle,
        run_id: u64,
        url: &str,
        reason: &str,
        message: &str,
    ) {
        if !self.comment_run_active(run_id) {
            return;
        }
        let now = now_seconds();
        let session_id = {
            let mut state = lock_state(&self.state);
            if state.run_id != run_id {
                return;
            }
            if state.last_comment_notice_reason == reason
                && now.saturating_sub(state.last_comment_notice_at) < 60
            {
                return;
            }
            state.last_comment_notice_reason = reason.to_string();
            state.last_comment_notice_at = now;
            if state.session_id.is_empty() {
                None
            } else {
                Some(state.session_id.clone())
            }
        };
        let text = format!("没找到评论区/输入框，这条先没评（原因：{message}）");
        self.store.log(DiagnosticEntry {
            at: now,
            session_id: session_id.clone(),
            channel: Some(ChannelType::Cdp),
            level: "info".to_string(),
            code: "COMMENT_BUBBLE".to_string(),
            message: format!("kind=failed text={text}"),
        });
        self.store.log(DiagnosticEntry {
            at: now,
            session_id,
            channel: Some(ChannelType::Cdp),
            level: "warn".to_string(),
            code: "COMMENT_SKIPPED".to_string(),
            message: format!(
                "url={} reason={} message={}",
                sanitize_url_for_storage(url),
                reason,
                message
            ),
        });
        let _ = app.emit(
            "video-comment-bubble",
            serde_json::json!({ "kind": "failed", "text": text }),
        );
        let _ = app.emit(
            "video-auto-comment",
            serde_json::json!({ "ok": false, "message": text }),
        );
    }

    /// 异步生成「看完感悟」并回写 session.digest；失败降级模板并标 reflection=template。
    fn spawn_reflection(self: &Arc<Self>, app: &AppHandle, session_id: String, items: Vec<ContentItem>) {
        if items.is_empty() {
            return;
        }
        let engine = self.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let model = {
                let state = lock_state(&engine.state);
                state.comment_model.clone()
            };
            let generated = match model.as_ref() {
                Some(model) => tokio::time::timeout(
                    Duration::from_secs(25),
                    super::reflection::generate_reflection(&app, &items, model),
                )
                .await
                .unwrap_or_else(|_| Err("感悟模型超时".to_string())),
                None => Err("没有传入当前聊天模型配置".to_string()),
            };
            let (text, source) = match generated {
                Ok(text) => (text, "model"),
                Err(error) => {
                    engine.log_event(
                        Some(&session_id),
                        None,
                        "warn",
                        "REFLECTION_FALLBACK",
                        format!("reason={} mood={}", error, super::reflection::mood_key(&items)),
                    );
                    (
                        super::reflection::template_reflection(&items, super::reflection::reflection_timestamp()),
                        "template",
                    )
                }
            };
            let mut session = match engine.store.get_session(&session_id) {
                Some(session) => session,
                None => return,
            };
            let Some(mut digest) = session.digest.take() else {
                return;
            };
            digest.reflection = Some(text.clone());
            digest.reflection_source = Some(source.to_string());
            session.digest = Some(digest);
            engine.store.save_session(&session);
            engine.log_event(
                Some(&session_id),
                None,
                "info",
                "REFLECTION_BUILT",
                format!(
                    "reflection={} chars={} text={}",
                    source,
                    text.chars().count(),
                    text
                ),
            );
            let _ = app.emit("video-session-updated", engine.snapshot());
        });
    }

    fn finish_run_if_collecting(
        self: &Arc<Self>,
        app: &AppHandle,
        run_id: u64,
        reason: StopReason,
        produce_digest: bool,
    ) {
        let should_finish = {
            let state = lock_state(&self.state);
            state.run_id == run_id
                && !state.finalized
                && matches!(
                    state.phase,
                    Phase::Preparing | Phase::AwaitingLogin | Phase::Collecting | Phase::UserTakeover
                )
                && !self.stop.load(Ordering::SeqCst)
                && self.run_id.load(Ordering::SeqCst) == run_id
        };
        if should_finish {
            self.finish_run(app, run_id, reason, produce_digest);
        }
    }

    fn finalize_state_for_run(
        &self,
        run_id: u64,
        reason: StopReason,
        produce_digest: bool,
    ) -> Option<(VideoSession, Vec<ContentItem>, Platform, u64, String, bool)> {
        let mut state = lock_state(&self.state);
        if state.run_id != run_id || state.finalized {
            return None;
        }
        state.finalized = true;
        // 风控原因永远不可被其它原因或 ParseFailed 覆盖。
        let effective_reason = if reason == StopReason::RiskControl
            || state.error_code.as_deref() == Some("RISK_CONTROL")
        {
            StopReason::RiskControl
        } else if produce_digest && state.items.is_empty() {
            // 0 条时不要笼统记成「异常崩溃」（QA U5）：按真实原因细分。
            match state.error_code.as_deref() {
                Some("LOGIN_REQUIRED") => StopReason::LoginRequired,
                Some(_) => reason,
                None => StopReason::ParseFailed,
            }
        } else {
            reason
        };
        let produce_digest =
            produce_digest && effective_reason != StopReason::RiskControl;
        let ended_at = now_seconds();
        state.ended_at = Some(ended_at);
        state.stop_reason = Some(effective_reason);
        state.waiting_for_browser = false;
        let mut diagnostics = 0;
        if produce_digest {
            try_transition(&mut state.phase, Phase::Digesting, &mut diagnostics);
        } else {
            try_transition(&mut state.phase, Phase::Interrupted, &mut diagnostics);
        }
        let summary = format!(
            "collected={} distinct={} failed={} reason={:?}",
            state.collected_rounds,
            state.collected_ids.len(),
            state.failed_urls,
            effective_reason
        );
        let session = VideoSession {
            session_id: state.session_id.clone(),
            platform: state.platform,
            account_id: state.account_id.clone(),
            started_at: state.started_at,
            ended_at: Some(ended_at),
            stop_reason: Some(effective_reason),
            channel_capability: state.channel.capability,
            item_count: state.items.len() as u32,
            strong_count: 0,
            filtered_count: state.filtered_count,
            error_code: state.error_code.clone(),
            schema_version: SCHEMA_VERSION,
            items: state.items.clone(),
            digest: None,
            comments: state.comments.clone(),
        };
        Some((
            session,
            state.items.clone(),
            state.platform,
            ended_at,
            summary,
            produce_digest,
        ))
    }

    fn mark_ended_for_run(&self, run_id: u64) -> bool {
        let mut state = lock_state(&self.state);
        if state.run_id != run_id {
            return false;
        }
        let mut diagnostics = 0;
        try_transition(&mut state.phase, Phase::Ended, &mut diagnostics);
        state.persist_failed = self.store.persist_failed();
        true
    }

    fn finish_run(
        self: &Arc<Self>,
        app: &AppHandle,
        run_id: u64,
        reason: StopReason,
        produce_digest: bool,
    ) {
        let config = self.config();
        let profile = self.store.profile();
        let Some((mut session, items, platform, ended_at, summary, produce_digest)) =
            self.finalize_state_for_run(run_id, reason, produce_digest)
        else {
            return;
        };
        self.cancel_comment_task(Some(run_id));
        self.log_event(Some(&session.session_id), None, "info", "SESSION_SUMMARY", summary);

        if produce_digest {
            let mut scored = items.clone();
            for item in &mut scored {
                let verdict = score(item, &profile, item.source_confidence.max(0.1));
                item.verdict = Some(verdict);
            }
            session.items = scored.clone();
            session.strong_count = scored
                .iter()
                .filter(|item| {
                    item.verdict.as_ref().and_then(|verdict| verdict.level)
                        == Some(InterestLevel::Strong)
                })
                .count() as u32;

            let strong: Vec<ContentItem> = scored
                .iter()
                .filter(|item| {
                    item.verdict.as_ref().and_then(|verdict| verdict.level)
                        == Some(InterestLevel::Strong)
                })
                .cloned()
                .collect();
            let weak: Vec<ContentItem> = scored
                .iter()
                .filter(|item| {
                    item.verdict.as_ref().and_then(|verdict| verdict.level)
                        == Some(InterestLevel::Weak)
                })
                .cloned()
                .collect();

            // N7：需要 strong 才出摘要太苛刻；条目 ≥2 时把条目放宽成 strong 再生成。
            let mut strong_for_digest = strong.clone();
            if strong_for_digest.is_empty() && scored.len() >= 2 {
                let mut relaxed = scored.clone();
                for item in relaxed.iter_mut().take(5) {
                    if item.verdict.is_none() {
                        item.verdict = Some(score(item, &profile, item.source_confidence.max(0.1)));
                    }
                    if let Some(verdict) = item.verdict.as_mut() {
                        verdict.level = Some(InterestLevel::Strong);
                    }
                }
                strong_for_digest = relaxed;
            }
            if let Some(draft) = build_digest(&session.session_id, platform, &strong_for_digest, &weak, 5) {
                self.store.log(DiagnosticEntry {
                    at: ended_at,
                    session_id: Some(session.session_id.clone()),
                    channel: None,
                    level: "info".to_string(),
                    code: "DIGEST_BUILT".to_string(),
                    message: format!("items={} strong={}", draft.items.len(), strong_for_digest.len()),
                });
                let item_keys: Vec<String> =
                    draft.items.iter().map(|item| item.item_key.clone()).collect();
                let cluster_keys: Vec<String> = draft
                    .items
                    .iter()
                    .map(|item| item.cluster_key.clone())
                    .collect();
                let history = self.store.deliveries();
                let decision = can_deliver(
                    &session.session_id,
                    &item_keys,
                    &cluster_keys,
                    &history,
                    config.daily_deliveries,
                    ended_at,
                );
                if decision.allowed {
                    let mut pending = self.store.pending();
                    pending.enqueue(draft.clone(), ended_at);
                    self.store.save_pending(&pending);
                    self.log_event(
                        Some(&session.session_id),
                        None,
                        "info",
                        "DELIVERY_QUEUED",
                        format!("digest_items={} pending={}", draft.items.len(), pending.items.len()),
                    );
                    let _ = app.emit(
                        "video-summary-pending",
                        serde_json::json!({ "sessionId": session.session_id, "digest": draft }),
                    );
                    let _ = app.emit(
                        "video-pending-changed",
                        serde_json::json!({ "count": pending.items.len() }),
                    );
                } else {
                    self.store.log(DiagnosticEntry {
                        at: ended_at,
                        session_id: Some(session.session_id.clone()),
                        channel: None,
                        level: "info".to_string(),
                        code: "DELIVERY_SKIPPED".to_string(),
                        message: decision.reason,
                    });
                }
                session.digest = Some(Digest {
                    session_id: session.session_id.clone(),
                    theme_line: draft.theme_line.clone(),
                    generator: draft.generator,
                    status: DigestStatus::Pending,
                    total_chars: draft.total_chars,
                    created_at: ended_at,
                    items: draft.items.clone(),
                    reflection: None,
                    reflection_source: None,
                });
            }

            let mut quick_skip_authors: Vec<(String, u32)> = Vec::new();
            for item in &scored {
                if item
                    .signals
                    .iter()
                    .any(|signal| signal.kind == SignalKind::QuickSkip)
                {
                    if let Some(author) = item.author.clone() {
                        if let Some(entry) =
                            quick_skip_authors.iter_mut().find(|(name, _)| name == &author)
                        {
                            entry.1 = entry.1.saturating_add(1);
                        } else {
                            quick_skip_authors.push((author, 1));
                        }
                    }
                }
            }
            let strong_tags: Vec<String> = strong
                .iter()
                .flat_map(|item| item.tags.clone())
                .collect::<Vec<_>>();
            let mut profile_update = profile.clone();
            learn_from_session(
                &mut profile_update,
                &session.session_id,
                &strong_tags,
                strong.first().and_then(|item| item.author.as_deref()),
                &quick_skip_authors,
            );
            self.store.save_profile(&profile_update);
        }

        self.store.save_session(&session);
        // 感悟：异步生成并回写 session.digest（不阻塞停止/不放待投递正文）。
        if produce_digest {
            self.spawn_reflection(app, session.session_id.clone(), session.items.clone());
        }
        if !self.mark_ended_for_run(run_id) {
            return;
        }
        // U10：仅回收本 run_id 持有的专用浏览器实例，绝不误关后续新会话的实例。
        self.close_browser_for_run(run_id);
        let snapshot_to_emit = self.snapshot();
        let _ = app.emit("video-session-updated", snapshot_to_emit);
    }

    fn comment_run_active(&self, run_id: u64) -> bool {
        if self.stop.load(Ordering::SeqCst) || self.run_id.load(Ordering::SeqCst) != run_id {
            return false;
        }
        let state = lock_state(&self.state);
        state.run_id == run_id
            && !state.finalized
            && matches!(
                state.phase,
                Phase::Collecting | Phase::AwaitingLogin | Phase::UserTakeover
            )
    }

    /// 在独立任务中完成模型生成、预演/发送和回读验证。
    ///
    /// 返回完成通知通道；真实评论模式下主循环会等待该通道（或 `stop`/超时信号）再切页，
    /// 保证生成、发送与独立回读全部落在同一目标标签与文档身份上；一旦停止、撤权或换代立刻中止。
    fn spawn_auto_comment(
        self: &Arc<Self>,
        app: AppHandle,
        facts: PageFacts,
        run_id: u64,
        dry_run: bool,
        bound_target_id: String,
        bound_doc_id: String,
    ) -> tokio::sync::oneshot::Receiver<()> {
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let engine = self.clone();
        let engine_for_abort = self.clone();
        let join = tauri::async_runtime::spawn(async move {
            struct TaskClearGuard {
                engine: Arc<SessionEngine>,
                run_id: u64,
                _signal: FinishSignal,
            }
            impl Drop for TaskClearGuard {
                fn drop(&mut self) {
                    if let Ok(mut guard) = self.engine.comment_task.lock() {
                        if guard.as_ref().map(|(id, _)| *id) == Some(self.run_id) {
                            *guard = None;
                        }
                    }
                }
            }
            // T-62：任务被停止/换代 abort 或正常结束时，都要清掉属于自己的 pending 提案槽位。
            struct ProposalSlotGuard {
                engine: Arc<SessionEngine>,
                proposal_id: Option<String>,
            }
            impl Drop for ProposalSlotGuard {
                fn drop(&mut self) {
                    if let Some(proposal_id) = self.proposal_id.take() {
                        self.engine.clear_pending_proposal(&proposal_id);
                    }
                }
            }
            let _task_guard = TaskClearGuard {
                engine: engine.clone(),
                run_id,
                _signal: FinishSignal(Some(done_tx)),
            };
            if !engine.comment_run_active(run_id) {
                return;
            }
            let (platform, session_id, account_id) = {
                let state = lock_state(&engine.state);
                if state.run_id != run_id {
                    return;
                }
                (
                    state.platform,
                    state.session_id.clone(),
                    state.account_id.clone(),
                )
            };
            let safe_fact_url =
                sanitize_url_for_storage(facts.canonical_url.as_deref().unwrap_or(""));
            if facts.hints.captcha_visible || facts.hints.risk_banner {
                engine.terminate_run_with_reason(
                    &app,
                    run_id,
                    StopReason::RiskControl,
                    "RISK_CONTROL",
                    login::RISK_MESSAGE,
                    false,
                );
                return;
            }
            if platform == Platform::Douyin
                && (facts.canonical_url.as_deref().map(crate::video::douyin::is_detail_url) != Some(true)
                    || facts.hints.login_visible)
            {
                let reason = if facts.hints.login_visible {
                    "LOGIN_REQUIRED"
                } else {
                    "PARSER_MISMATCH"
                };
                if !engine.comment_run_active(run_id) {
                    return;
                }
                engine.store.log(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: Some(session_id.clone()),
                    channel: Some(ChannelType::Cdp),
                    level: "warn".to_string(),
                    code: "COMMENT_SKIPPED".to_string(),
                    message: format!("platform=douyin reason={reason} url={safe_fact_url}"),
                });
                return;
            }
            if !dry_run && !engine.live_comment_permitted(run_id, platform, account_id.as_deref()) {
                engine.log_event(
                    Some(&session_id),
                    Some(ChannelType::Cdp),
                    "info",
                    "COMMENT_REVOKED",
                    format!("url={safe_fact_url} stage=before_gen action=abort"),
                );
                return;
            }
            let model = {
                let state = lock_state(&engine.state);
                if state.run_id != run_id {
                    return;
                }
                state.comment_model.clone()
            };
            let generated = match model.as_ref() {
                Some(model) => match tokio::time::timeout(
                    Duration::from_secs(90),
                    generate_quality_comment(&app, &facts, model),
                )
                .await
                {
                    Ok(result) => result,
                    Err(_) => Err("COMMENT_GEN timeout=90s 评论生成超时，本轮跳过".to_string()),
                },
                None => Err("没有传入当前聊天模型配置，未生成评论".to_string()),
            };
            // 生成期间若已 stop 或换代，禁止旧任务再写诊断、计数或触发 UI 事件。
            if !engine.comment_run_active(run_id) {
                return;
            }
            if let Ok(meta) = &generated {
                engine.store.log(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: Some(session_id.clone()),
                    channel: Some(ChannelType::Cdp),
                    level: "info".to_string(),
                    code: "COMMENT_GEN".to_string(),
                    message: format!(
                        "thinking={} attempts={} finish={} tokens={} duration={}ms truncated={} text={}",
                        meta.thinking,
                        meta.attempts,
                        if meta.truncated { "length" } else { "stop" },
                        meta.text.chars().count(),
                        meta.duration_ms,
                        meta.truncated,
                        meta.text
                    ),
                });
            }
            let comment = match generated
                .map(|value| value.text)
                .and_then(|raw| sanitize_comment(&raw))
            {
                Ok(comment) => comment,
                Err(error) => {
                    if !engine.comment_run_active(run_id) {
                        return;
                    }
                    let message = format!("{}：{}", facts.title, error);
                    engine.store.log(DiagnosticEntry {
                        at: now_seconds(),
                        session_id: Some(session_id.clone()),
                        channel: Some(ChannelType::Cdp),
                        level: "warn".to_string(),
                        code: "COMMENT_MODEL_FAILED".to_string(),
                        message: message.clone(),
                    });
                    let _ = app.emit(
                        "video-auto-comment",
                        serde_json::json!({
                            "ok": false,
                            "message": message,
                        }),
                    );
                    let bubble_text = "模型没有生成评论，本轮没有发送。";
                    engine.store.log(DiagnosticEntry {
                        at: now_seconds(),
                        session_id: Some(session_id.clone()),
                        channel: Some(ChannelType::Cdp),
                        level: "info".to_string(),
                        code: "COMMENT_BUBBLE".to_string(),
                        message: format!("kind=failed text={bubble_text}"),
                    });
                    let _ = app.emit(
                        "video-comment-bubble",
                        serde_json::json!({
                            "kind": "failed",
                            "text": bubble_text,
                        }),
                    );
                    return;
                }
            };
            if !engine.comment_run_active(run_id) {
                return;
            }

            // 提交前二次复核实发授权：若用户已开启预演或关闭自动评论，立刻降级为预演或取消发送。
            let mut effective_dry_run = dry_run;
            if !effective_dry_run
                && !engine.live_comment_permitted(run_id, platform, account_id.as_deref())
            {
                let cfg = engine.config();
                if cfg.auto_comment && cfg.comment_dry_run {
                    effective_dry_run = true;
                    engine.log_event(
                        Some(&session_id),
                        Some(ChannelType::Cdp),
                        "info",
                        "COMMENT_REVOKED",
                        format!("url={safe_fact_url} stage=after_gen action=downgrade_dry_run"),
                    );
                } else {
                    engine.log_event(
                        Some(&session_id),
                        Some(ChannelType::Cdp),
                        "info",
                        "COMMENT_REVOKED",
                        format!("url={safe_fact_url} stage=after_gen action=abort"),
                    );
                    return;
                }
            }

            if effective_dry_run {
                engine.store.log(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: Some(session_id.clone()),
                    channel: Some(ChannelType::Cdp),
                    level: "info".to_string(),
                    code: "COMMENT_DRY_RUN".to_string(),
                    message: format!("url={safe_fact_url} text={comment}"),
                });
                {
                    let mut state = lock_state(&engine.state);
                    if state.run_id != run_id || !engine.comment_run_active(run_id) {
                        return;
                    }
                    state.comment_count = state.comment_count.saturating_add(1);
                    state.comment_dry_run_count = state.comment_dry_run_count.saturating_add(1);
                    state.last_comment_text = comment.clone();
                    state.last_comment_dry_run = true;
                    state.last_comment_verified = false;
                    state.last_comment_at = now_seconds();
                    state.comments.push(SessionComment {
                        text: comment.clone(),
                        url: safe_fact_url.clone(),
                        title: facts.title.clone(),
                        dry_run: true,
                        verified: false,
                        at: now_seconds(),
                    });
                }
                let dry_run_text = comment_bubble(&facts.title, &comment, platform);
                engine.store.log(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: Some(session_id.clone()),
                    channel: Some(ChannelType::Cdp),
                    level: "info".to_string(),
                    code: "COMMENT_BUBBLE".to_string(),
                    message: format!("kind=dry-run text={dry_run_text}"),
                });
                let _ = app.emit(
                    "video-comment-bubble",
                    serde_json::json!({
                        "kind": "dry-run",
                        "text": dry_run_text,
                    }),
                );
                let _ = app.emit(
                    "video-auto-comment",
                    serde_json::json!({ "ok": true, "message": "评论预演已生成，未发送" }),
                );
                let _ = app.emit("video-session-updated", engine.snapshot());
                return;
            }

            // T-62：开启逐条确认后，真实评论必须先进入唯一 pending 提案并等用户点「发布」。
            // 取消/过期/会话停止/授权撤销/气泡关闭一律不提交；未确认前 submit 次数严格为 0。
            let mut confirmed_proposal_id: Option<String> = None;
            if engine.config().comment_confirm {
                let proposal_id = engine.next_proposal_id(run_id);
                let created_at_ms = now_unix_ms();
                let expires_at_ms = created_at_ms.saturating_add(COMMENT_PROPOSAL_TTL_MS);
                let (decision_tx, mut decision_rx) =
                    tokio::sync::oneshot::channel::<ProposalDecision>();
                {
                    let mut guard = match engine.pending_proposal.lock() {
                        Ok(guard) => guard,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                    if guard.is_some() {
                        engine.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "info",
                            "COMMENT_DECLINED",
                            format!("proposalId=busy url={safe_fact_url} reason=pending-exists"),
                        );
                        return;
                    }
                    *guard = Some(PendingCommentProposal {
                        proposal_id: proposal_id.clone(),
                        run_id,
                        session_id: session_id.clone(),
                        expires_at_ms,
                        sender: Some(decision_tx),
                    });
                }
                let mut slot_guard = ProposalSlotGuard {
                    engine: engine.clone(),
                    proposal_id: Some(proposal_id.clone()),
                };
                engine.log_event(
                    Some(&session_id),
                    Some(ChannelType::Cdp),
                    "info",
                    "COMMENT_PROPOSAL",
                    format!(
                        "proposalId={} url={} expiresAt={}",
                        proposal_id, safe_fact_url, expires_at_ms
                    ),
                );
                let _ = app.emit(
                    "video-comment-proposal",
                    serde_json::json!({
                        "proposalId": proposal_id,
                        "sessionId": session_id,
                        "kind": "confirm",
                        "text": comment,
                        "title": facts.title.clone(),
                        "url": safe_fact_url,
                        "itemKey": facts.item_key.clone(),
                        "description": facts.description.clone(),
                        "tags": facts.tags.clone(),
                        "expiresAt": expires_at_ms,
                        "previewOnly": false,
                        "at": created_at_ms,
                    }),
                );
                let decision: Result<(), &'static str> = loop {
                    if !engine.comment_run_active(run_id) {
                        break Err("session-stopped");
                    }
                    let now_ms = now_unix_ms();
                    if now_ms >= expires_at_ms {
                        break Err("expired");
                    }
                    let wait_ms = (expires_at_ms - now_ms).clamp(1, 250);
                    match tokio::time::timeout(
                        Duration::from_millis(wait_ms),
                        &mut decision_rx,
                    )
                    .await
                    {
                        Ok(Ok(ProposalDecision::Approve)) => break Ok(()),
                        Ok(Ok(ProposalDecision::Decline)) => break Err("declined"),
                        Ok(Err(_)) => break Err("expired"),
                        Err(_) => continue,
                    }
                };
                engine.clear_pending_proposal(&proposal_id);
                slot_guard.proposal_id = None;
                match decision {
                    Ok(()) => {
                        if now_unix_ms() >= expires_at_ms {
                            engine.log_event(
                                Some(&session_id),
                                Some(ChannelType::Cdp),
                                "info",
                                "COMMENT_DECLINED",
                                format!("proposalId={} url={} reason=expired", proposal_id, safe_fact_url),
                            );
                            return;
                        }
                        if !engine.live_comment_permitted(run_id, platform, account_id.as_deref()) {
                            engine.log_event(
                                Some(&session_id),
                                Some(ChannelType::Cdp),
                                "info",
                                "COMMENT_DECLINED",
                                format!("proposalId={} url={} reason=revoked", proposal_id, safe_fact_url),
                            );
                            let text = "授权已变化，这条评论已取消，没有发送。";
                            let _ = app.emit(
                                "video-comment-bubble",
                                serde_json::json!({
                                    "kind": "cancelled",
                                    "proposalId": proposal_id,
                                    "reason": "revoked",
                                    "text": text,
                                }),
                            );
                            let _ = app.emit(
                                "video-auto-comment",
                                serde_json::json!({ "ok": false, "message": text }),
                            );
                            let _ = app.emit("video-session-updated", engine.snapshot());
                            return;
                        }
                        engine.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "info",
                            "COMMENT_CONFIRMED",
                            format!("proposalId={} url={}", proposal_id, safe_fact_url),
                        );
                        confirmed_proposal_id = Some(proposal_id.clone());
                    }
                    Err(reason) => {
                        let text = match reason {
                            "expired" => "那条评论等太久，已经取消啦，没有发送。",
                            "declined" => "好，这条不发了。",
                            _ => "本轮观看已停止，那条评论没有发送。",
                        };
                        engine.log_event(
                            Some(&session_id),
                            Some(ChannelType::Cdp),
                            "info",
                            "COMMENT_DECLINED",
                            format!("proposalId={} url={} reason={}", proposal_id, safe_fact_url, reason),
                        );
                        if reason != "session-stopped" {
                            let _ = app.emit(
                                "video-comment-bubble",
                                serde_json::json!({
                                    "kind": "cancelled",
                                    "proposalId": proposal_id,
                                    "reason": reason,
                                    "text": text,
                                }),
                            );
                            let _ = app.emit(
                                "video-auto-comment",
                                serde_json::json!({ "ok": false, "message": text }),
                            );
                            let _ = app.emit("video-session-updated", engine.snapshot());
                        }
                        return;
                    }
                }
            }

            // 获取与手动评论互斥的执行锁，并全程复用同一绑定 target/docId 路径执行。
            let Ok(_comment_guard) = engine.comment_exec_lock.try_lock() else {
                engine.comment_failure_notice_for_run(
                    &app,
                    run_id,
                    &safe_fact_url,
                    "comment-busy",
                    "当前已有手动或其它评论操作在进行中，本条跳过",
                );
                return;
            };

            let expected_url = facts.canonical_url.clone().unwrap_or_default();
            let expected_id = video_id_from_url(&expected_url).unwrap_or_default();
            let port = {
                let state = lock_state(&engine.state);
                if state.run_id != run_id {
                    return;
                }
                state.cdp_port
            };
            if port == 0 {
                engine.comment_failure_notice_for_run(
                    &app,
                    run_id,
                    &safe_fact_url,
                    "comment-not-ready",
                    "专用浏览器端口无效",
                );
                return;
            }
            let Ok(mut cdp) =
                CdpSession::connect_to_target(port, platform, &bound_target_id).await
            else {
                engine.comment_failure_notice_for_run(
                    &app,
                    run_id,
                    &safe_fact_url,
                    "page-changed",
                    "绑定视频标签已关闭或切换",
                );
                return;
            };

            let current_before = cdp.current_url().await;
            if !page_matches_target(&current_before, platform, &expected_id)
                || !engine.comment_run_active(run_id)
            {
                engine.comment_failure_notice_for_run(
                    &app,
                    run_id,
                    &safe_fact_url,
                    "page-changed",
                    "视频页面已经切走",
                );
                return;
            }

            // 提交前记录同一文档的身份、风控、登录态、编辑器草稿状态和现有评论列表基线。
            let probe_before = cdp
                .evaluate(Self::COMMENT_SUBMIT_PROBE_JS, std::time::Duration::from_secs(6))
                .await
                .ok();
            let Some(before_ref) = probe_before.as_ref() else {
                engine.comment_failure_notice_for_run(
                    &app,
                    run_id,
                    &safe_fact_url,
                    "probe-failed",
                    "提交前无法探测目标页面，停止写入",
                );
                return;
            };
            if before_ref.get("risk").and_then(|v| v.as_bool()) == Some(true) {
                engine.terminate_run_with_reason(
                    &app,
                    run_id,
                    StopReason::RiskControl,
                    "RISK_CONTROL",
                    login::RISK_MESSAGE,
                    false,
                );
                return;
            }
            if before_ref.get("loggedIn").and_then(|v| v.as_bool()) == Some(false) {
                engine.comment_failure_notice_for_run(
                    &app,
                    run_id,
                    &safe_fact_url,
                    "LOGIN_REQUIRED",
                    "账号当前未登录，已取消自动评论",
                );
                return;
            }
            let effective_doc_id = before_ref
                .get("docId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !bound_doc_id.is_empty() && effective_doc_id != bound_doc_id {
                engine.comment_failure_notice_for_run(
                    &app,
                    run_id,
                    &safe_fact_url,
                    "page-changed",
                    "页面文档在等待期间已刷新或切换",
                );
                return;
            }
            let existing_draft = before_ref
                .get("editorText")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if !existing_draft.is_empty() {
                engine.comment_failure_notice_for_run(
                    &app,
                    run_id,
                    &safe_fact_url,
                    "draft-present",
                    "评论框已有用户草稿，已跳过写入",
                );
                return;
            }
            let expected_nickname = before_ref
                .get("nickname")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            if !engine.live_comment_permitted(run_id, platform, account_id.as_deref()) {
                engine.log_event(
                    Some(&session_id),
                    Some(ChannelType::Cdp),
                    "info",
                    "COMMENT_REVOKED",
                    format!("url={safe_fact_url} stage=before_submit action=abort"),
                );
                return;
            }

            let report = match engine
                .post_comment_on_session(
                    Some(&app),
                    &mut cdp,
                    platform,
                    &comment,
                    Some(&expected_id),
                    Some(run_id),
                )
                .await
            {
                Ok(report) if report.ok => report,
                Ok(report) => {
                    let reason = if report.reason.trim().is_empty() {
                        "unknown".to_string()
                    } else {
                        report.reason.clone()
                    };
                    if reason == "risk-control" {
                        engine.terminate_run_with_reason(
                            &app,
                            run_id,
                            StopReason::RiskControl,
                            "RISK_CONTROL",
                            login::RISK_MESSAGE,
                            false,
                        );
                        return;
                    }
                    engine.comment_failure_notice_for_run(
                        &app,
                        run_id,
                        &safe_fact_url,
                        &reason,
                        &report.message,
                    );
                    return;
                }
                Err(error) => {
                    engine.comment_failure_notice_for_run(
                        &app,
                        run_id,
                        &safe_fact_url,
                        &error.code,
                        &error.message,
                    );
                    return;
                }
            };
            if !engine.comment_run_active(run_id) {
                return;
            }

            // 同一已绑定目标上完成回读：仅在 B 站/编辑器确认仍持有完整同一评论时才触发一次容器内可信提交，
            // 若页面或文档身份不确定则立即中止，绝不盲目重发。
            let mut trusted = String::new();
            let mut page_changed = false;
            let current_after_submit = cdp.current_url().await;
            let doc_after_submit = Self::read_doc_id(&mut cdp).await.unwrap_or_default();
            if !page_matches_target(&current_after_submit, platform, &expected_id)
                || (!effective_doc_id.is_empty()
                    && !doc_after_submit.is_empty()
                    && doc_after_submit != effective_doc_id)
            {
                page_changed = true;
            } else if platform != Platform::Douyin && Self::comment_editor_holds(&mut cdp, &comment).await {
                if engine.live_comment_permitted(run_id, platform, account_id.as_deref()) {
                    if let Some((x, y)) = Self::comment_submit_point(&mut cdp).await {
                        let _ = cdp.click_at(x, y).await;
                        trusted = "trusted-click".to_string();
                        tokio::time::sleep(Duration::from_millis(900)).await;
                    }
                    if Self::comment_editor_holds(&mut cdp, &comment).await {
                        let _ = cdp.press_ctrl_enter().await;
                        trusted = format!("{trusted}+trusted-ctrl-enter");
                        tokio::time::sleep(Duration::from_millis(900)).await;
                    }
                }
            }

            let diag = report
                .detail
                .get("diag")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            if diag.get("captcha").and_then(|value| value.as_bool()) == Some(true)
                || diag.get("apiCode").and_then(|value| value.as_i64()) == Some(412)
            {
                engine.terminate_run_with_reason(
                    &app,
                    run_id,
                    StopReason::RiskControl,
                    "RISK_CONTROL",
                    login::RISK_MESSAGE,
                    false,
                );
                return;
            }

            let unique_receipt_id = diag
                .get("apiRpid")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();

            let mut verified = false;
            let mut risk_detected = false;
            let mut submit_line = format!(
                "clicked={} disabled={} trusted={} pageChanged={}",
                report
                    .detail
                    .get("clicked")
                    .and_then(|value| value.as_str())
                    .unwrap_or(""),
                report
                    .detail
                    .get("disabled")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false),
                trusted,
                page_changed
            );
            if !page_changed {
                let _ = cdp
                    .evaluate(
                        "(function(){var s=document.querySelector('#commentapp,bili-comments,.comment-container,#comment,[data-e2e=\"comment-list\"],#comment-input-container');if(s){s.scrollIntoView({block:'center'});}return true;})()",
                        std::time::Duration::from_secs(3),
                    )
                    .await;
                tokio::time::sleep(Duration::from_millis(1200)).await;
                let readback_ctx = ReadbackContext {
                    platform: Some(platform),
                    expected_id: &expected_id,
                    bound_doc_id: &effective_doc_id,
                    expected_nickname: &expected_nickname,
                    unique_receipt_id: &unique_receipt_id,
                    veto_reason: false,
                };
                for attempt in 0..2u8 {
                    let probe_url = cdp.current_url().await;
                    if !page_matches_target(&probe_url, platform, &expected_id) {
                        page_changed = true;
                        verified = false;
                        break;
                    }
                    if let Ok(after) = cdp
                        .evaluate(Self::COMMENT_SUBMIT_PROBE_JS, std::time::Duration::from_secs(6))
                        .await
                    {
                        if after.get("risk").and_then(|v| v.as_bool()) == Some(true) {
                            risk_detected = true;
                            verified = false;
                            break;
                        }
                        let verdict = verify_comment_readback_with_context(
                            &readback_ctx,
                            probe_before.as_ref(),
                            &after,
                            &comment,
                        );
                        verified = verdict.verified;
                        page_changed = verdict.page_changed;
                        submit_line = format!(
                            "clicked={} disabled={} trusted={} editorFound={} editorCleared={} listDelta={} totalItems={} matchedIndex={:?} pageChanged={}",
                            report
                                .detail
                                .get("clicked")
                                .and_then(|value| value.as_str())
                                .unwrap_or(""),
                            report
                                .detail
                                .get("disabled")
                                .and_then(|value| value.as_bool())
                                .unwrap_or(false),
                            trusted,
                            verdict.editor_found,
                            verdict.editor_cleared,
                            verdict.list_delta,
                            verdict.total_items,
                            verdict.matched_index,
                            verdict.page_changed
                        );
                        if verified || page_changed || attempt == 1 || !engine.comment_run_active(run_id) {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(1000)).await;
                    } else {
                        break;
                    }
                }
            }
            if risk_detected {
                engine.terminate_run_with_reason(
                    &app,
                    run_id,
                    StopReason::RiskControl,
                    "RISK_CONTROL",
                    login::RISK_MESSAGE,
                    false,
                );
                return;
            }
            if !engine.comment_run_active(run_id) {
                return;
            }
            // 白名单诊断摘要：禁止把原始 DOM/HTML/未知探针对象落盘。
            if !diag.is_null() {
                let step = diag.get("step").and_then(|v| v.as_str()).unwrap_or("");
                let api_code = diag.get("apiCode").and_then(|v| v.as_i64());
                let has_editor = diag.get("hasEditor").and_then(|v| v.as_bool()).unwrap_or(false);
                let has_button = diag.get("hasButton").and_then(|v| v.as_bool()).unwrap_or(false);
                engine.store.log(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: Some(session_id.clone()),
                    channel: Some(ChannelType::Cdp),
                    level: "info".to_string(),
                    code: "COMMENT_SUBMIT_DEBUG".to_string(),
                    message: format!(
                        "url={safe_fact_url} step={step} hasEditor={has_editor} hasButton={has_button} apiCode={api_code:?}"
                    ),
                });
                if let Some(code) = api_code {
                    engine.store.log(DiagnosticEntry {
                        at: now_seconds(),
                        session_id: Some(session_id.clone()),
                        channel: Some(ChannelType::Cdp),
                        level: if code == 0 { "info" } else { "warn" }.to_string(),
                        code: "COMMENT_API_FALLBACK".to_string(),
                        message: format!(
                            "via=api-fallback code={} hasReceipt={} domVerified={}",
                            code,
                            !unique_receipt_id.is_empty(),
                            verified
                        ),
                    });
                }
            }
            engine.store.log(DiagnosticEntry {
                at: now_seconds(),
                session_id: Some(session_id.clone()),
                channel: Some(ChannelType::Cdp),
                level: "info".to_string(),
                code: "COMMENT_SUBMIT".to_string(),
                message: format!("url={safe_fact_url} {submit_line}"),
            });
            if !verified {
                engine.set_runtime_error_for_run(
                    run_id,
                    "COMMENT_NOT_SUBMITTED",
                    "已尝试评论但未在页面回读确认（未自动重发）。",
                );
                let api_code = diag.get("apiCode").and_then(|value| value.as_i64());
                let fail_reason = if page_changed {
                    "page-changed".to_string()
                } else if let Some(code) = api_code {
                    format!("api-{code}")
                } else {
                    "attempted-unverified".to_string()
                };
                let fail_hint = if page_changed {
                    "回读前视频页面已切走"
                } else {
                    match api_code {
                        Some(-101) => "接口返回 -101：未登录",
                        Some(-111) => "接口返回 -111：csrf 失效（重新登录试试）",
                        Some(-107) => "接口返回 -107：账号未转正，需先在 B 站答题/转正才能评论",
                        Some(12002) => "接口返回 12002：评论太频繁",
                        Some(412) => "接口返回 412：触发风控",
                        Some(_) => "接口返回错误，评论没发出去",
                        None => "已尝试提交但未通过同页面回读核验，未自动重发",
                    }
                };
                engine.store.log(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: Some(session_id.clone()),
                    channel: Some(ChannelType::Cdp),
                    level: "warn".to_string(),
                    code: "COMMENT_POSTED".to_string(),
                    message: format!(
                        "url={safe_fact_url} verified=false status=attempted_unverified reason={fail_reason} {submit_line}"
                    ),
                });
                {
                    let mut state = lock_state(&engine.state);
                    if state.run_id != run_id {
                        return;
                    }
                    state.last_comment_dry_run = false;
                    state.last_comment_verified = false;
                    state.last_comment_at = now_seconds();
                    state.comments.push(SessionComment {
                        text: comment.clone(),
                        url: safe_fact_url.clone(),
                        title: facts.title.clone(),
                        dry_run: false,
                        verified: false,
                        at: now_seconds(),
                    });
                }
                let bubble_text = format!("已尝试评论但未验证成功（{fail_hint}）：《{}》", facts.title);
                engine.store.log(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: Some(session_id.clone()),
                    channel: Some(ChannelType::Cdp),
                    level: "warn".to_string(),
                    code: "COMMENT_BUBBLE".to_string(),
                    message: format!("kind=failed text={bubble_text}"),
                });
                let _ = app.emit(
                    "video-comment-bubble",
                    serde_json::json!({ "kind": "failed", "text": bubble_text, "proposalId": confirmed_proposal_id.clone() }),
                );
                let _ = app.emit(
                    "video-auto-comment",
                    serde_json::json!({ "ok": false, "message": bubble_text }),
                );
                let _ = app.emit("video-session-updated", engine.snapshot());
                let _ = report;
                return;
            }
            let message = "评论已提交并回读验证";
            {
                let mut state = lock_state(&engine.state);
                if state.run_id != run_id || !engine.comment_run_active(run_id) {
                    return;
                }
                state.comment_count = state.comment_count.saturating_add(1);
                state.last_comment_text = comment.clone();
                state.last_comment_dry_run = false;
                state.last_comment_verified = true;
                state.last_comment_at = now_seconds();
                state.comments.push(SessionComment {
                    text: comment.clone(),
                    url: safe_fact_url.clone(),
                    title: facts.title.clone(),
                    dry_run: false,
                    verified: true,
                    at: now_seconds(),
                });
            }
            engine.store.log(DiagnosticEntry {
                at: now_seconds(),
                session_id: Some(session_id.clone()),
                channel: Some(ChannelType::Cdp),
                level: "info".to_string(),
                code: "COMMENT_POSTED".to_string(),
                message: format!(
                    "url={safe_fact_url} verified=true {submit_line}"
                ),
            });
            let bubble_text = comment_bubble(&facts.title, &comment, platform);
            engine.store.log(DiagnosticEntry {
                at: now_seconds(),
                session_id: Some(session_id.clone()),
                channel: Some(ChannelType::Cdp),
                level: "info".to_string(),
                code: "COMMENT_BUBBLE".to_string(),
                message: format!("kind=posted text={bubble_text}"),
            });
            let _ = app.emit(
                "video-comment-bubble",
                serde_json::json!({ "kind": "posted", "text": bubble_text, "proposalId": confirmed_proposal_id }),
            );
            let _ = app.emit(
                "video-auto-comment",
                serde_json::json!({ "ok": true, "message": message }),
            );
            let _ = app.emit("video-session-updated", engine.snapshot());
            let _ = report;
        });
        if let Ok(mut guard) = engine_for_abort.comment_task.lock() {
            *guard = Some((run_id, join));
        }
        done_rx
    }

    /// 抖音 Draft.js 编辑器走 CDP 可信点击 + Input.insertText：严格核验焦点、无草稿、完整文本和所属容器提交按钮。
    async fn douyin_trusted_comment(
        session: &mut CdpSession,
        text: &str,
        reason: &str,
        detail: &serde_json::Value,
    ) -> Option<CommentReport> {
        const SEND_PROBE_JS: &str = r#"(function () {
  function vis(el) {
    if (!el) return false;
    try {
      var b = el.getBoundingClientRect(), s = getComputedStyle(el);
      return b.width > 8 && b.height > 8 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity || 1) > 0.05;
    } catch (e) { return false; }
  }
  var risk = Array.from(document.querySelectorAll('.geetest_panel,.geetest_holder,.verify-wrap,#captcha_container,.captcha,[class*="captcha" i],[class*="slider" i],.slider-verify,[class*="verify-slider" i],[class*="sliderCaptcha" i],iframe[src*="captcha" i],iframe[src*="geetest" i],iframe[src*="verify" i],iframe[src*="risk" i],iframe[src*="slider" i]')).some(vis)
    || /(账号存在异常|访问频繁|操作过于频繁|异常访问|安全限制|网络存在风险|风控验证|安全验证|滑块验证|请完成验证|完成验证后继续|risk control|verify you are human|too many requests)/i.test(((document.title || '') + '\n' + ((document.body && document.body.innerText) || '')).slice(0, 4000));
  var ed = Array.from(document.querySelectorAll('[data-e2e="comment-input"], .comment-input-inner-container [contenteditable="true"], .public-DraftEditor-content[contenteditable="true"], textarea[placeholder*="评论"]')).filter(vis)[0] || null;
  var edText = ed ? (ed.tagName === 'TEXTAREA' || ed.tagName === 'INPUT' ? ed.value : (ed.innerText || ed.textContent || '')).trim() : '';
  var ae = document.activeElement;
  var activeInEditor = !!(ed && ae && (ae === ed || (ed.contains && ed.contains(ae))));
  var edRect = ed ? ed.getBoundingClientRect() : null;
  var edPt = edRect ? { x: edRect.left + edRect.width / 2, y: edRect.top + edRect.height / 2 } : null;
  var scope = ed ? ((ed.closest && ed.closest('.comment-input-inner-container, #comment-input-container, .commentInput-right-ct, form')) || ed.parentElement) : null;
  var btn = null;
  if (scope) {
    btn = Array.from(scope.querySelectorAll('[data-e2e="comment-post"],[data-e2e="comment-submit"],.commentInput-right-ct .jfGCpJo0,.commentInput-right-ct .wchsYBpK')).filter(vis)[0] || null;
    if (!btn) {
      var rightCt = scope.classList && scope.classList.contains('commentInput-right-ct') ? scope : scope.querySelector('.commentInput-right-ct');
      if (rightCt) {
        var spans = Array.from(rightCt.querySelectorAll('span')).filter(function (sp) { return vis(sp) && (!sp.querySelector || !sp.querySelector('input[type="file"]')); });
        if (spans.length >= 2) btn = spans[spans.length - 1];
      }
    }
    if (!btn) {
      btn = Array.from(scope.querySelectorAll('button,[role="button"]')).filter(function (n) {
        return vis(n) && !n.disabled && n.getAttribute('aria-disabled') !== 'true' && /发布|发送|评论|post|send/i.test((n.textContent || '').trim());
      })[0] || null;
    }
  }
  var pt = null;
  if (btn) {
    var r = btn.getBoundingClientRect();
    pt = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }
  return { risk: risk, editorFound: !!ed, activeInEditor: activeInEditor, editorText: edText, editorPoint: edPt, sendPoint: pt };
})()"#;

        let point = detail
            .get("editorPoint")
            .filter(|pt| pt.get("x").is_some() && pt.get("y").is_some())
            .or_else(|| detail.get("placeholderPoint"))?;
        let x = point.get("x").and_then(|item| item.as_f64())?;
        let y = point.get("y").and_then(|item| item.as_f64())?;
        if !x.is_finite() || !y.is_finite() || x < 0.0 || y < 0.0 {
            return None;
        }
        session.click_at(x, y).await.ok()?;
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;

        let mut pre = session
            .evaluate(SEND_PROBE_JS, std::time::Duration::from_secs(5))
            .await
            .ok()?;
        if pre.get("risk").and_then(|v| v.as_bool()).unwrap_or(false) {
            return Some(CommentReport {
                ok: false,
                reason: "risk-control".to_string(),
                message: "激活评论框时检测到验证码或风控，已停止发送".to_string(),
                platform: "douyin".to_string(),
                detail: serde_json::json!({ "trusted": true }),
            });
        }
        if !pre.get("editorFound").and_then(|v| v.as_bool()).unwrap_or(false) {
            return Some(CommentReport {
                ok: false,
                reason: "no-editor".to_string(),
                message: "未能激活真实可见评论输入框，未执行键盘输入".to_string(),
                platform: "douyin".to_string(),
                detail: serde_json::json!({ "trusted": true }),
            });
        }
        let pre_text = pre
            .get("editorText")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if !pre_text.is_empty() && !comment_exact_normalized_match(&pre_text, text) {
            return Some(CommentReport {
                ok: false,
                reason: "draft-present".to_string(),
                message: "评论框已有用户未发送草稿，已取消覆盖写入".to_string(),
                platform: "douyin".to_string(),
                detail: serde_json::json!({ "trusted": true }),
            });
        }
        if !pre.get("activeInEditor").and_then(|v| v.as_bool()).unwrap_or(false) {
            if let Some(pt) = pre.get("editorPoint") {
                if let (Some(ex), Some(ey)) = (pt.get("x").and_then(|v| v.as_f64()), pt.get("y").and_then(|v| v.as_f64())) {
                    let _ = session.click_at(ex, ey).await;
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
            }
            pre = session
                .evaluate(SEND_PROBE_JS, std::time::Duration::from_secs(5))
                .await
                .ok()?;
            if !pre.get("activeInEditor").and_then(|v| v.as_bool()).unwrap_or(false) {
                return Some(CommentReport {
                    ok: false,
                    reason: "editor-focus-lost".to_string(),
                    message: "焦点不在绑定的评论编辑器内，停止输入".to_string(),
                    platform: "douyin".to_string(),
                    detail: serde_json::json!({ "trusted": true }),
                });
            }
        }
        if reason != "no-button" && pre_text.is_empty() {
            session.insert_text(text).await.ok()?;
            tokio::time::sleep(std::time::Duration::from_millis(450)).await;
        }

        let probed = session
            .evaluate(SEND_PROBE_JS, std::time::Duration::from_secs(5))
            .await
            .ok()?;
        if probed.get("risk").and_then(|v| v.as_bool()).unwrap_or(false) {
            return Some(CommentReport {
                ok: false,
                reason: "risk-control".to_string(),
                message: "评论前检测到验证码或风控，已停止发送".to_string(),
                platform: "douyin".to_string(),
                detail: serde_json::json!({ "trusted": true }),
            });
        }
        let written = probed
            .get("editorText")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !comment_exact_normalized_match(written, text) {
            return Some(CommentReport {
                ok: false,
                reason: "write-mismatch".to_string(),
                message: "输入后编辑器全文与目标评论不一致，未触发发送".to_string(),
                platform: "douyin".to_string(),
                detail: serde_json::json!({ "trusted": true, "editorCleared": false }),
            });
        }
        if let Some(send_pt) = probed.get("sendPoint").filter(|pt| !pt.is_null()) {
            if let (Some(bx), Some(by)) = (
                send_pt.get("x").and_then(|v| v.as_f64()),
                send_pt.get("y").and_then(|v| v.as_f64()),
            ) {
                let _ = session.click_at(bx, by).await;
                tokio::time::sleep(std::time::Duration::from_millis(900)).await;
            }
        }
        let mut after = session
            .evaluate(SEND_PROBE_JS, std::time::Duration::from_secs(5))
            .await
            .ok()?;
        if after.get("risk").and_then(|v| v.as_bool()).unwrap_or(false) {
            return Some(CommentReport {
                ok: false,
                reason: "risk-control".to_string(),
                message: "评论中检测到验证码或风控，已停止后续按键操作".to_string(),
                platform: "douyin".to_string(),
                detail: serde_json::json!({ "trusted": true }),
            });
        }
        let mut cleared = after
            .get("editorText")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().is_empty())
            .unwrap_or(false);
        if !cleared
            && after
                .get("activeInEditor")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
        {
            let _ = session.press_enter().await;
            tokio::time::sleep(std::time::Duration::from_millis(900)).await;
            after = session
                .evaluate(SEND_PROBE_JS, std::time::Duration::from_secs(5))
                .await
                .ok()?;
            if after.get("risk").and_then(|v| v.as_bool()).unwrap_or(false) {
                return Some(CommentReport {
                    ok: false,
                    reason: "risk-control".to_string(),
                    message: "评论后检测到验证码或风控，已停止会话".to_string(),
                    platform: "douyin".to_string(),
                    detail: serde_json::json!({ "trusted": true }),
                });
            }
            cleared = after
                .get("editorText")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().is_empty())
                .unwrap_or(false);
        }
        let prefix: String = text.trim().chars().take(24).collect();
        Some(CommentReport {
            ok: cleared,
            reason: if cleared { "sent" } else { "COMMENT_NOT_SUBMITTED" }.to_string(),
            message: if cleared {
                "已提交抖音评论（可信输入），等待回读确认".to_string()
            } else {
                "抖音评论编辑器未清空，未确认发送成功".to_string()
            },
            platform: "douyin".to_string(),
            detail: serde_json::json!({
                "editorCleared": cleared,
                "trusted": true,
                "prefix": prefix,
            }),
        })
    }

    /// 在当前视频页面里发一条评论（手动发送入口，与自动评论共用锁和执行路径）。
    pub async fn post_comment(&self, text: &str) -> VideoResult<CommentReport> {
        self.post_comment_with_app(None, text).await
    }

    pub(crate) async fn post_comment_with_app(
        &self,
        app: Option<&AppHandle>,
        text: &str,
    ) -> VideoResult<CommentReport> {
        let Ok(_guard) = self.comment_exec_lock.try_lock() else {
            return Err(VideoError::new(
                "COMMENT_BUSY",
                "正在执行自动评论，请稍候再手动发送",
            ));
        };
        let (port, platform, phase, active_target_id) = {
            let state = lock_state(&self.state);
            (
                state.cdp_port,
                state.platform,
                state.phase,
                state.active_target_id.clone(),
            )
        };
        if port == 0 || phase == Phase::Idle {
            return Err(VideoError::new(
                "comment-not-ready",
                "还没有在刷视频：先点「开始」，让小狗打开专用浏览器再评论",
            ));
        }
        let mut session =
            crate::video::cdp::CdpSession::connect_to_target(port, platform, &active_target_id)
                .await
                .map_err(|failure| {
                    VideoError::with_detail(
                        "comment-cdp",
                        "连不上绑定目标页，评论没有发出去",
                        format!("{failure:?}"),
                    )
                })?;
        self.post_comment_on_session(app, &mut session, platform, text, None, None)
            .await
    }

    async fn post_comment_on_session(
        &self,
        app: Option<&AppHandle>,
        session: &mut CdpSession,
        platform: Platform,
        text: &str,
        expected_id: Option<&str>,
        run_id_check: Option<u64>,
    ) -> VideoResult<CommentReport> {
        if let Some(run_id) = run_id_check {
            if !self.comment_run_active(run_id) {
                return Err(VideoError::new("COMMENT_REVOKED", "会话已停止，已取消评论"));
            }
        }
        let current_url = session.current_url().await;
        if let Some(expected_id) = expected_id {
            if !page_matches_target(&current_url, platform, expected_id) {
                return Ok(CommentReport {
                    ok: false,
                    reason: "page-changed".to_string(),
                    message: "当前页面已切离目标视频，停止评论".to_string(),
                    platform: platform.as_str().to_string(),
                    detail: serde_json::Value::Null,
                });
            }
        } else if !current_url.is_empty() && !platform.matches_url(&current_url) {
            return Ok(CommentReport {
                ok: false,
                reason: "page-changed".to_string(),
                message: "当前标签不是受支持的平台页面，停止评论".to_string(),
                platform: platform.as_str().to_string(),
                detail: serde_json::Value::Null,
            });
        }

        let script = if platform == Platform::Xiaohongshu {
            crate::video::comment::build_xhs_comment_script(text)
        } else if platform == Platform::Douyin {
            crate::video::comment::build_douyin_comment_script(text)
        } else {
            crate::video::comment::build_comment_script(text)
        }
        .map_err(|message| VideoError::new("comment-invalid", message))?;

        let value = session
            .evaluate(&script, std::time::Duration::from_secs(8))
            .await
            .map_err(|failure| {
                VideoError::with_detail(
                    "comment-eval",
                    "执行评论脚本失败",
                    format!("{failure:?}"),
                )
            })?;

        // evaluate 返回的是 JSON 字符串（脚本里自己 stringify），这里解出结果。
        let raw = value
            .as_str()
            .map(|text| text.to_string())
            .unwrap_or_else(|| value.to_string());
        let parsed: serde_json::Value = serde_json::from_str(&raw)
            .map_err(|error| VideoError::with_detail("comment-parse", "评论结果解析失败", error.to_string()))?;
        let mut ok = parsed.get("ok").and_then(|item| item.as_bool()).unwrap_or(false);
        let mut reason = parsed
            .get("reason")
            .and_then(|item| item.as_str())
            .unwrap_or("unknown")
            .to_string();
        let mut message = parsed
            .get("message")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string();
        let detail = parsed
            .get("detail")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        if platform == Platform::Douyin && !ok
            && matches!(reason.as_str(), "needs-trusted-input" | "no-button")
        {
            if let Some(report) = Self::douyin_trusted_comment(session, text, &reason, &detail).await {
                if report.reason == "risk-control" {
                    if let Some(engine) = app.map(engine) {
                        engine.terminate_active_run_for_risk(app.expect("app checked"));
                    } else {
                        self.stop.store(true, Ordering::SeqCst);
                        self.set_runtime_error("RISK_CONTROL", "检测到验证码或风控，评论与本轮会话已停止");
                    }
                }
                return Ok(report);
            }
        }
        if platform == Platform::Douyin && ok {
            let cleared = detail.get("editorCleared").and_then(|item| item.as_bool()).unwrap_or(false);
            if !cleared {
                ok = false;
                reason = "COMMENT_NOT_SUBMITTED".to_string();
                message = "抖音评论编辑器未清空，未确认发送成功".to_string();
            }
        }
        if reason == "risk-control" {
            if let Some(engine) = app.map(engine) {
                engine.terminate_active_run_for_risk(app.expect("app checked"));
            } else {
                self.stop.store(true, Ordering::SeqCst);
                self.set_runtime_error("RISK_CONTROL", "检测到验证码或风控，评论与本轮会话已停止");
            }
        }
        if platform == Platform::Xiaohongshu {
            if reason == "script-error" {
                self.store.log(DiagnosticEntry {
                    at: now_seconds(),
                    session_id: {
                        let mut state = lock_state(&self.state);
                        if state.session_id.is_empty() {
                            None
                        } else {
                            Some(state.session_id.clone())
                        }
                    },
                    channel: Some(ChannelType::Cdp),
                    level: "warn".to_string(),
                    code: "XHS_COMMENT_STEP".to_string(),
                    message: format!(
                        "step=script ok=false reason=script-error message={message}"
                    ),
                });
            }
            if let Some(steps) = detail.get("steps").and_then(|item| item.as_array()) {
                for step in steps {
                    self.store.log(DiagnosticEntry {
                        at: now_seconds(),
                        session_id: {
                            let mut state = lock_state(&self.state);
                            if state.session_id.is_empty() { None } else { Some(state.session_id.clone()) }
                        },
                        channel: Some(ChannelType::Cdp),
                        level: if step.get("ok").and_then(|item| item.as_bool()).unwrap_or(false) { "info" } else { "warn" }.to_string(),
                        code: "XHS_COMMENT_STEP".to_string(),
                        message: format!(
                            "step={} ok={} reason={}",
                            step.get("step").and_then(|item| item.as_str()).unwrap_or(""),
                            step.get("ok").and_then(|item| item.as_bool()).unwrap_or(false),
                            step.get("reason").and_then(|item| item.as_str()).unwrap_or("")
                        ),
                    });
                }
            }
        }
        Ok(CommentReport {
            ok,
            reason,
            message,
            platform: platform.as_str().to_string(),
            detail,
        })
    }
    pub fn list_sessions(&self, limit: u32) -> Vec<SessionSummary> {
        let pending_ids: std::collections::HashSet<String> = self
            .store
            .pending()
            .items
            .iter()
            .map(|entry| entry.digest.session_id.clone())
            .collect();
        let mut sessions = self.store.list_sessions(limit);
        for session in &mut sessions {
            session.has_pending = pending_ids.contains(&session.session_id);
        }
        sessions
    }

    pub fn get_session(&self, session_id: &str) -> VideoResult<VideoSession> {
        self.store
            .get_session(session_id)
            .ok_or_else(|| VideoError::new("NOT_FOUND", "找不到这个观看会话。"))
    }

    pub fn profile(&self) -> UserProfile {
        self.store.profile()
    }

    pub fn save_profile(&self, profile: &UserProfile) {
        self.store.save_profile(profile);
    }

    pub fn take_pending_digest(&self, app: &AppHandle) -> Option<DigestDraft> {
        let mut pending = self.store.pending();
        let entry = pending.take_first()?;
        self.store.save_pending(&pending);
        let _ = app.emit(
            "video-pending-changed",
            serde_json::json!({ "count": pending.items.len() }),
        );
        Some(entry.digest)
    }

    pub fn mark_delivery(
        &self,
        app: &AppHandle,
        session_id: &str,
        outcome: DeliveryOutcome,
    ) -> VideoResult<DeliveryRecord> {
        let draft = {
            let pending = self.store.pending();
            pending
                .items
                .iter()
                .find(|entry| entry.digest.session_id == session_id)
                .map(|entry| entry.digest.clone())
        };
        let (item_keys, cluster_keys) = draft
            .map(|draft| {
                (
                    draft.items.iter().map(|item| item.item_key.clone()).collect::<Vec<_>>(),
                    draft.items.iter().map(|item| item.cluster_key.clone()).collect::<Vec<_>>(),
                )
            })
            .unwrap_or_default();
        let existing = self.store.deliveries();
        let record = super::delivery::record_outcome(
            session_id,
            item_keys,
            cluster_keys,
            outcome,
            &existing,
        );
        self.store.append_delivery(&record);
        let mut pending = self.store.pending();
        pending.remove_session(session_id);
        self.store.save_pending(&pending);
        let _ = app.emit(
            "video-pending-changed",
            serde_json::json!({ "count": pending.items.len() }),
        );
        Ok(record)
    }

    pub fn diagnostics(&self, limit: u32) -> Vec<DiagnosticEntry> {
        self.store.diagnostics(limit)
    }

    pub fn clear_data(&self, scope: ClearScope, include_browser_profile: bool) -> VideoResult<ClearReport> {
        {
            let mut state = lock_state(&self.state);
            if matches!(
                state.phase,
                Phase::Preparing | Phase::AwaitingLogin | Phase::Collecting | Phase::UserTakeover | Phase::Digesting
            ) {
                return Err(VideoError::new("SESSION_RUNNING", "请先停止当前观看会话。"));
            }
        }
        let report = self.store.clear(scope, include_browser_profile);
        if include_browser_profile {
            let profile = browser::profile_dir();
            let _ = std::fs::remove_dir_all(profile);
            let accounts = browser::accounts_root();
            let _ = std::fs::remove_dir_all(accounts);
        }
        Ok(report)
    }

    pub fn probe_channels(&self, platform: Option<Platform>) -> Vec<ChannelState> {
        let selected = platform.unwrap_or_else(|| lock_state(&self.state).platform);
        ChannelManager::new_for_platform(selected).states().to_vec()
    }

    pub fn close_browser(&self) -> VideoResult<()> {
        self.close_browser_instance();
        Ok(())
    }

    /// 当前专用浏览器实例现状：面板高级设置里展示「会复用上次实例 / 会先清理残留再启动」。
    pub fn browser_status(&self) -> BrowserStatus {
        let state_profile = {
            let state = lock_state(&self.state);
            if !state.profile_dir.as_os_str().is_empty() {
                Some(state.profile_dir.clone())
            } else {
                None
            }
        };
        let profile = state_profile.unwrap_or_else(|| {
            self.accounts
                .lock()
                .ok()
                .and_then(|accounts| accounts.active())
                .map(|account| browser::resolve_profile(&account.profile_dir))
                .unwrap_or_else(browser::profile_dir)
        });
        let marker = browser::read_marker();
        let (marker_present, marker_matches, marker_pid_alive, marker_cdp_ready, marker_port) =
            match marker.as_ref() {
                Some(marker) => (
                    true,
                    browser::same_profile(&marker.profile_dir, &profile),
                    browser::pid_alive_browser(marker.pid),
                    browser::cdp_ready(marker.port),
                    Some(marker.port),
                ),
                None => (false, false, false, false, None),
            };
        let owned_alive = self.owned_reusable(&profile);
        let owned = match self.browser.lock() {
            Ok(browser) => browser
                .as_ref()
                .map(|owned| (owned.instance.handle().pid, owned.instance.handle().port)),
            Err(poisoned) => poisoned
                .into_inner()
                .as_ref()
                .map(|owned| (owned.instance.handle().pid, owned.instance.handle().port)),
        };
        let decision = browser::reuse_decision(
            owned_alive,
            marker_matches,
            marker_pid_alive,
            marker_cdp_ready,
        );
        let reuse = match decision {
            browser::BrowserReuse::Owned => "owned",
            browser::BrowserReuse::External => "external",
            browser::BrowserReuse::Fresh => "fresh",
        };
        BrowserStatus {
            pid: owned.map(|(pid, _)| pid).or(if marker_pid_alive {
                marker.as_ref().map(|marker| marker.pid)
            } else {
                None
            }),
            port: owned.map(|(_, port)| port).or(marker_port),
            profile_dir: profile.to_string_lossy().into_owned(),
            marker_present,
            marker_pid_alive,
            cdp_ready: owned_alive || marker_cdp_ready,
            reuse: reuse.to_string(),
        }
    }

    /// 首次登录：这是唯一允许把窗口提到前台的路径。
    ///
    /// 成功判据（QA U2）：真的出现一个可见的浏览器窗口且 CDP 可用；否则报中文错误、
    /// 关掉本次启动的进程并写诊断日志，绝不「提示成功但没窗口」。
    pub async fn open_login_window(&self, platform: Platform, account_id: Option<&str>) -> VideoResult<()> {
        let profile = if let Some(account_id) = account_id {
            let mut accounts = self.accounts.lock().map_err(|_| VideoError::new("ACCOUNT_ERROR", "小狗账号状态不可用。"))?;
            let account = accounts
                .list()
                .into_iter()
                .find(|item| item.id == account_id)
                .ok_or_else(|| VideoError::new("ACCOUNT_NOT_FOUND", "找不到这个小狗账号。"))?;
            if account.platform != platform {
                return Err(VideoError::new("ACCOUNT_PLATFORM_MISMATCH", "小狗账号的平台和登录窗口不一致。"));
            }
            let profile = browser::resolve_profile(&account.profile_dir);
            let _ = accounts.mark_login_started(account_id);
            profile
        } else {
            browser::profile_dir()
        };

        let not_visible = || {
            VideoError::new(
                "LOGIN_WINDOW_NOT_VISIBLE",
                "小狗专用浏览器已在运行，但没能把登录窗显示出来。请在任务栏找到它手动打开，或在高级设置里点「关闭专用浏览器」后重试。",
            )
        };

        // 1) 已有同 profile 实例（内存里或上次留下的）：接管它，把登录页开成新标签并前置。
        if self.owned_reusable(&profile) {
            let port = match self.browser.lock() {
                Ok(browser) => browser
                    .as_ref()
                    .map(|owned| owned.instance.handle().port)
                    .unwrap_or(0),
                Err(poisoned) => poisoned
                    .into_inner()
                    .as_ref()
                    .map(|owned| owned.instance.handle().port)
                    .unwrap_or(0),
            };
            if browser::focus_browser_window(platform) {
                return Ok(());
            }
            let _ = browser::open_target(port, platform.feed_url());
            tokio::time::sleep(Duration::from_millis(600)).await;
            if browser::focus_browser_window(platform) {
                return Ok(());
            }
            return Err(not_visible());
        }
        if let Some(handle) = browser::find_reusable(&profile) {
            let port = handle.port;
            self.install_browser(0, BrowserInstance::External(handle));
            let _ = browser::open_target(port, platform.feed_url());
            tokio::time::sleep(Duration::from_millis(600)).await;
            if browser::focus_browser_window(platform) {
                return Ok(());
            }
            return Err(not_visible());
        }

        // 2) 没有可复用实例：先清掉残留（占着 profile 的旧实例会让新进程静默转交），再启动。
        browser::close_profile_instance(&profile);
        self.close_browser_instance();
        let port = browser::pick_port(browser::DEFAULT_PORT)?;
        let mut process = browser::launch(platform, port, &profile, true)?;
        let pid = process.handle.pid;
        if !browser::wait_for_cdp_async(port, browser::CDP_READY_TIMEOUT).await {
            process.close();
            browser::clear_marker();
            self.abort_start(
                Phase::Stopped,
                "CDP_UNAVAILABLE",
                "小狗专用浏览器启动后没有打开调试接口，登录窗没有打开。",
            );
            return Err(VideoError::with_detail(
                "CDP_UNAVAILABLE",
                "小狗专用浏览器启动后没有打开调试接口，登录窗没有打开。请确认电脑上 Chrome/Edge 能正常启动后重试。",
                format!("port={port} profile={}", profile.display()),
            ));
        }
        if !browser::wait_for_visible_window_async(pid, browser::LOGIN_WINDOW_TIMEOUT).await {
            // CDP 起来了但没有可见窗口：多半被旧实例转交/最小化了，关掉并报错。
            process.close();
            browser::clear_marker();
            self.abort_start(
                Phase::Stopped,
                "LOGIN_WINDOW_NOT_VISIBLE",
                "小狗专用浏览器已经启动，但没有出现可见的登录窗口。",
            );
            return Err(VideoError::with_detail(
                "LOGIN_WINDOW_NOT_VISIBLE",
                "小狗专用浏览器已经启动，但没有出现可见的登录窗口。请先点「关闭专用浏览器」再重试。",
                format!("pid={pid} port={port}"),
            ));
        }
        let handle = process.handle.clone();
        browser::write_marker(&handle);
        self.install_browser(0, BrowserInstance::Owned(process));
        let _ = browser::focus_browser_window(platform);
        Ok(())
    }

    pub fn pending(&self) -> Option<DigestDraft> {
        self.store
            .pending()
            .items
            .first()
            .map(|entry| entry.digest.clone())
    }

    /// 扩展/UIA 通道上报：只接受已归一化的页面事实，可信度由调用方按通道赋值。
    pub fn ingest_facts(&self, facts: &PageFacts) -> bool {
        let mut state = lock_state(&self.state);
        if !matches!(state.phase, Phase::Collecting | Phase::UserTakeover) {
            return false;
        }
        let now = now_seconds();
        if let Some(url) = facts.canonical_url.clone() {
            state.current_url = url;
        }
        match merge_facts(&mut state.items, facts, now) {
            MergeOutcome::Filtered => {
                state.filtered_count = state.filtered_count.saturating_add(1);
                false
            }
            MergeOutcome::Ignored => false,
            _ => true,
        }
    }
}

#[cfg(windows)]
fn foreground_title_process() -> Option<(String, String)> {
    use windows::{
        Win32::{
            Foundation::{CloseHandle, HWND},
            System::Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
            UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW},
        },
        core::PWSTR,
    };

    unsafe {
        let hwnd: HWND = GetForegroundWindow();
        if hwnd.is_invalid() {
            return None;
        }
        let mut title = [0u16; 512];
        let length = GetWindowTextW(hwnd, &mut title) as usize;
        let title = String::from_utf16_lossy(&title[..length.min(title.len())]);

        let mut process_id = 0u32;
        windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId(
            hwnd,
            Some(&mut process_id),
        );
        if process_id == 0 {
            return None;
        }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id).ok()?;
        let mut path = [0u16; 32768];
        let mut path_length = path.len() as u32;
        let readable = QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(path.as_mut_ptr()),
            &mut path_length,
        )
        .is_ok();
        let _ = CloseHandle(process);
        if !readable {
            return None;
        }
        let executable = std::path::Path::new(&String::from_utf16_lossy(
            &path[..path_length as usize],
        ))
        .file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())?;
        Some((title, executable))
    }
}

#[cfg(not(windows))]
fn foreground_title_process() -> Option<(String, String)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video::extract::normalize_facts;
    use crate::video::extract::RawFacts;
    use crate::video::model::Platform;

    #[test]
    fn all_platforms_require_login_and_risk_has_priority() {
        for platform in [Platform::Bilibili, Platform::Douyin, Platform::Xiaohongshu] {
            assert!(adapter_for(platform).login_probe_script("null").contains(platform.as_str()));
            let waiting = serde_json::json!({"loggedIn": false});
            assert_eq!(login::decision(&waiting, Duration::ZERO), login::Decision::Wait);
            assert_eq!(login::decision(&waiting, Duration::from_secs(120)), login::Decision::Stop(StopReason::LoginRequired));
            let risk = serde_json::json!({"loggedIn": false, "loginWall": true, "captchaVisible": true});
            assert_eq!(login::decision(&risk, Duration::ZERO), login::Decision::Stop(StopReason::RiskControl));
            assert_eq!(login::decision(&serde_json::json!({"loggedIn": true}), Duration::ZERO), login::Decision::Allow);
        }
    }

    #[test]
    fn transition_matrix_covers_all_pairs() {
        let phases = [
            Phase::Idle,
            Phase::Preparing,
            Phase::AwaitingLogin,
            Phase::Collecting,
            Phase::UserTakeover,
            Phase::Digesting,
            Phase::Ended,
            Phase::Interrupted,
            Phase::Blocked,
            Phase::Stopped,
        ];
        let mut valid = 0;
        let mut invalid = 0;
        for current in phases {
            for next in phases {
                let mut state = current;
                let mut diagnostics = 0;
                if try_transition(&mut state, next, &mut diagnostics) {
                    valid += 1;
                    assert_eq!(state, next);
                } else {
                    invalid += 1;
                    assert_eq!(state, current);
                    assert_eq!(diagnostics, 1);
                }
            }
        }
        assert_eq!(valid + invalid, 100);
        assert!(valid >= 15);
    }

    #[test]
    fn illegal_transition_is_ignored() {
        let mut phase = Phase::Idle;
        let mut diagnostics = 0;
        assert!(!try_transition(&mut phase, Phase::Collecting, &mut diagnostics));
        assert_eq!(phase, Phase::Idle);
        assert_eq!(diagnostics, 1);
    }

    fn facts(position: u64, liked: bool) -> PageFacts {
        let raw = RawFacts {
            item_id: "BV1Q541167Qg".to_string(),
            title: "标题".to_string(),
            author: "作者".to_string(),
            duration_seconds: 120,
            position_seconds: position,
            playing: true,
            visible: true,
            liked,
            on_feed: false,
            url: "https://www.bilibili.com/video/BV1Q541167Qg".to_string(),
            ..RawFacts::default()
        };
        normalize_facts(raw, Platform::Bilibili, 1.0).expect("facts")
    }

    #[test]
    fn same_item_is_merged_not_duplicated() {
        let mut items = Vec::new();
        assert_eq!(merge_facts(&mut items, &facts(10, false), 10), MergeOutcome::New);
        assert_eq!(merge_facts(&mut items, &facts(15, false), 20), MergeOutcome::Updated);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].watched_seconds, 5);
        assert_eq!(items[0].visits, 2);
    }

    #[test]
    fn seek_jump_records_signal_without_watch_time() {
        let mut items = Vec::new();
        merge_facts(&mut items, &facts(10, false), 10);
        merge_facts(&mut items, &facts(15, false), 15);
        merge_facts(&mut items, &facts(200, false), 20);
        assert_eq!(items[0].watched_seconds, 5);
        assert!(items[0]
            .signals
            .iter()
            .any(|signal| signal.kind == SignalKind::SeekBack));
    }

    #[test]
    fn like_signal_is_monotonic() {
        let mut items = Vec::new();
        merge_facts(&mut items, &facts(10, false), 10);
        merge_facts(&mut items, &facts(10, true), 11);
        merge_facts(&mut items, &facts(10, true), 12);
        let likes = items[0]
            .signals
            .iter()
            .filter(|signal| signal.kind == SignalKind::Like)
            .count();
        assert_eq!(likes, 1);
    }

    #[test]
    fn filtered_item_is_counted_not_stored() {
        let raw = RawFacts {
            title: "正在直播".to_string(),
            duration_seconds: 0,
            url: "https://www.bilibili.com/video/BV1".to_string(),
            ..RawFacts::default()
        };
        let facts = normalize_facts(raw, Platform::Bilibili, 1.0).expect("facts");
        let mut items = Vec::new();
        assert_eq!(merge_facts(&mut items, &facts, 10), MergeOutcome::Filtered);
        assert!(items.is_empty());
    }

    #[test]
    fn session_id_has_platform_and_date() {
        let id = new_session_id(Platform::Bilibili);
        assert!(id.starts_with("bili-"));
        assert!(id.rsplit('-').next().unwrap_or("").len() == 6);
        assert!(SessionEngine::COMMENT_SUBMIT_PROBE_JS.contains("[data-e2e=\"comment-item\"]"));
    }
}

#[cfg(test)]
mod comment_match_tests {
    use super::{
        comment_in_text, page_matches_target, sanitize_comment, verify_comment_readback,
        wait_for_comment_signal, FinishSignal, Platform,
    };
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    #[test]
    fn empty_model_output_is_rejected_without_template() {
        assert!(sanitize_comment("   ").is_err());
        assert!(sanitize_comment("求关注 https://example.com").is_err());
    }

    #[test]
    fn model_comment_is_cleaned_before_send() {
        let cleaned = sanitize_comment("看完了 求关注 @某人 https://example.com").unwrap();
        assert_eq!(cleaned, "看完了");
    }

    #[test]
    fn comment_in_text_matches() {
        assert!(comment_in_text("\u{6211}\u{53d1}\u{4e86}\u{ff1a}\u{8fd9}\u{4e2a}\u{8bb2}\u{5f97}\u{633a}\u{7ec6}\u{7684}\u{ff0c}\u{5148}\u{7801}\u{4f4f}\u{3002}", "\u{8fd9}\u{4e2a}\u{8bb2}\u{5f97}\u{633a}\u{7ec6}\u{7684}\u{ff0c}\u{5148}\u{7801}\u{4f4f}\u{3002}"));
        assert!(comment_in_text("\u{8fd9}\u{4e2a}\u{8bb2}\u{5f97}\u{633a}\u{7ec6}\u{7684}\u{5148}\u{7801}\u{4f4f}", "\u{8fd9}\u{4e2a}\u{8bb2}\u{5f97}\u{633a}\u{7ec6}\u{7684}\u{ff0c}\u{5148}\u{7801}\u{4f4f}\u{3002}"));
        assert!(!comment_in_text("\u{5b8c}\u{5168}\u{4e0d}\u{540c}\u{7684}\u{8bc4}\u{8bba}", "\u{8fd9}\u{4e2a}\u{8bb2}\u{5f97}\u{633a}\u{7ec6}\u{7684}\u{ff0c}\u{5148}\u{7801}\u{4f4f}\u{3002}"));
        assert!(!comment_in_text("", "x"));
    }

    #[test]
    fn douyin_readback_verifies_non_first_comment_item_and_rejects_false_positives() {
        let comment = "我趴在脚边看到现在，其实好多都没看懂，但尾巴一直摇～感觉好厉害呀！";
        let before = serde_json::json!({
            "editorText": "",
            "replyCount": 7,
            "totalItems": 7,
            "firstReply": "CT.Ryan 21小时前",
            "replyItems": [
                {"index": 0, "text": "CT.Ryan 21小时前"},
                {"index": 1, "text": "尘 厉害的，总结的很到位"},
                {"index": 2, "text": "古雨 手机验证无法用大陆的啊"},
                {"index": 3, "text": "路人甲 收藏了"},
                {"index": 4, "text": "路人乙 学到了"},
                {"index": 5, "text": "路人丙 打卡"},
                {"index": 6, "text": "路人丁 赞"}
            ]
        });

        // 1) 真机场景：listDelta=0（总 slot 仍为 7），新评论位于第 7 条 (index=6) -> 必须 verified=true。
        let after_at_index_6 = serde_json::json!({
            "editorText": "",
            "replyCount": 7,
            "totalItems": 7,
            "firstReply": "CT.Ryan 21小时前",
            "replyItems": [
                {"index": 0, "text": "CT.Ryan 21小时前"},
                {"index": 1, "text": "尘 厉害的，总结的很到位"},
                {"index": 2, "text": "古雨 手机验证无法用大陆的啊"},
                {"index": 3, "text": "路人甲 收藏了"},
                {"index": 4, "text": "路人乙 学到了"},
                {"index": 5, "text": "路人丙 打卡"},
                {"index": 6, "text": "一只小鸡毛\n...\n我趴在脚边看到现在，其实好多都没看懂，但尾巴一直摇～感觉好厉害呀！\n1分钟前·广东"}
            ]
        });
        let ok = verify_comment_readback(Some(&before), &after_at_index_6, comment);
        assert!(ok.verified);
        assert_eq!(ok.matched_index, Some(6));
        assert_eq!(ok.total_items, 7);
        assert_eq!(ok.list_delta, 0);

        // 2) 列表总数增加（例如懒加载），但新评论根本不在列表里 -> 严格 verified=false，禁止假阳性。
        let after_missing = serde_json::json!({
            "editorText": "",
            "replyCount": 9,
            "totalItems": 9,
            "firstReply": "CT.Ryan 21小时前",
            "replyItems": [
                {"index": 0, "text": "CT.Ryan 21小时前"},
                {"index": 6, "text": "无关评论"},
                {"index": 7, "text": "另一条无关评论"}
            ]
        });
        let missing = verify_comment_readback(Some(&before), &after_missing, comment);
        assert!(!missing.verified);
        assert_eq!(missing.matched_index, None);

        // 3) 编辑器里还留着草稿内容 -> 严格 verified=false。
        let mut still_draft = after_at_index_6.clone();
        still_draft["editorText"] = serde_json::json!(comment);
        let draft = verify_comment_readback(Some(&before), &still_draft, comment);
        assert!(!draft.verified);
        assert!(draft.still_editing);

        // 4) 发送前就已经存在于评论区（非本次新发） -> 严格 verified=false。
        let duplicate = verify_comment_readback(Some(&after_at_index_6), &after_at_index_6, comment);
        assert!(!duplicate.verified);
        assert!(duplicate.already_present_before);
    }

    #[test]
    fn cross_page_target_guard_rejects_different_douyin_video() {
        assert!(page_matches_target(
            "https://www.douyin.com/video/7718717543917178139?previous_page=1",
            Platform::Douyin,
            "video:7718717543917178139"
        ));
        assert!(!page_matches_target(
            "https://www.douyin.com/video/7699055723167361523",
            Platform::Douyin,
            "video:7718717543917178139"
        ));
        assert!(!page_matches_target(
            "https://www.douyin.com/jingxuan",
            Platform::Douyin,
            "video:7718717543917178139"
        ));
    }

    #[test]
    fn comment_wait_boundary_blocks_until_done_and_aborts_on_stop() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("tokio runtime");

        rt.block_on(async {
            // 1) 未收到 stop 时，必须等异步评论任务完成才返回 true（阻止抢先切页）。
            let stop = Arc::new(AtomicBool::new(false));
            let run_id_ref = Arc::new(AtomicU64::new(1));
            let completed = Arc::new(AtomicBool::new(false));
            let completed_task = completed.clone();
            let (tx, mut rx) = tokio::sync::oneshot::channel();
            tokio::spawn(async move {
                let _sig = FinishSignal(Some(tx));
                tokio::time::sleep(Duration::from_millis(120)).await;
                completed_task.store(true, Ordering::SeqCst);
            });
            let ok = wait_for_comment_signal(&stop, &run_id_ref, 1, &mut rx).await;
            assert!(ok);
            assert!(completed.load(Ordering::SeqCst));

            // 2) 收到 stop 信号时，必须立即退出返回 false，绝不卡死。
            let stop2 = Arc::new(AtomicBool::new(false));
            let stop2_bg = stop2.clone();
            let (_tx2, mut rx2) = tokio::sync::oneshot::channel::<()>();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(60)).await;
                stop2_bg.store(true, Ordering::SeqCst);
            });
            let started = std::time::Instant::now();
            let stopped_ok = wait_for_comment_signal(&stop2, &run_id_ref, 1, &mut rx2).await;
            assert!(!stopped_ok);
            assert!(started.elapsed() < Duration::from_secs(1));

            // 3) P1-04：有界截止时间 + Notify 唤醒 -> 超时返回 TimedOut，stop 唤醒立即返回 Aborted。
            let notify = tokio::sync::Notify::new();
            let stop3 = Arc::new(AtomicBool::new(false));
            let (_tx3, mut rx3) = tokio::sync::oneshot::channel::<()>();
            let timed_out = super::wait_for_comment_signal_with_deadline(
                &stop3,
                &run_id_ref,
                1,
                &mut rx3,
                &notify,
                Duration::from_millis(60),
            )
            .await;
            assert_eq!(timed_out, super::CommentWaitOutcome::TimedOut);
        });
    }

    #[test]
    fn lifecycle_locks_run_id_guards_and_risk_termination() {
        let root = std::env::temp_dir().join(format!(
            "maltese-session-lifecycle-test-{}",
            super::now_seconds()
        ));
        let engine = super::SessionEngine::new_for_test(&root);

        // P1-06：非法配置必须拒绝且不污染现有 config / state；重复 start 命中 already_running 不覆盖在跑配置。
        let invalid = super::VideoConfigPatch {
            max_minutes: Some(999),
            auto_comment: Some(true),
            comment_dry_run: Some(false),
            ..Default::default()
        };
        assert!(engine
            .try_prepare_start(Platform::Douyin, Some(&invalid), None)
            .is_err());
        assert!(!engine.config().auto_comment);
        assert!(engine.config().comment_dry_run);

        let valid_patch = super::VideoConfigPatch {
            page_interval_seconds: Some(30),
            max_minutes: Some(15),
            ..Default::default()
        };
        let (cfg1, acc1, model1, live1) = engine
            .try_prepare_start(Platform::Douyin, Some(&valid_patch), None)
            .expect("valid start config");
        assert!(!live1);
        let (run1, sid1, _) = engine
            .claim_start_slot(
                Platform::Douyin,
                acc1.map(|a| a.id),
                root.join("p1"),
                &cfg1,
                model1,
                live1,
            )
            .expect("claim run 1");
        assert_eq!(engine.snapshot().interval_seconds, 30);

        // 运行中重复抢占（不同参数）必须原样返回当前 snapshot 且不改 config。
        let overwrite_cfg = super::VideoConfig {
            provider: Platform::Bilibili,
            page_interval_seconds: 99,
            max_minutes: 99,
            auto_comment: true,
            comment_dry_run: false,
            ..Default::default()
        };
        let dup = engine.claim_start_slot(
            Platform::Bilibili,
            None,
            root.join("p2"),
            &overwrite_cfg,
            None,
            false,
        );
        assert!(dup.is_err());
        assert_eq!(engine.config().page_interval_seconds, 30);
        assert_eq!(engine.snapshot().session_id, sid1);

        // P1-03：风控终态统一走 begin_terminate_state + finalize_state_for_run + mark_ended_for_run，幂等且离开 running。
        assert!(engine
            .begin_terminate_state(
                run1,
                super::StopReason::RiskControl,
                "RISK_CONTROL",
                super::login::RISK_MESSAGE,
            )
            .is_some());
        let (session1, _, _, _, _, produce_digest) = engine
            .finalize_state_for_run(run1, super::StopReason::RiskControl, true)
            .expect("first finalize succeeds");
        assert!(!produce_digest);
        assert_eq!(session1.stop_reason, Some(super::StopReason::RiskControl));
        assert!(engine.mark_ended_for_run(run1));
        let snap1 = engine.snapshot();
        assert!(!snap1.running);
        assert_eq!(snap1.phase, super::Phase::Interrupted);
        assert_eq!(snap1.error_code.as_deref(), Some("RISK_CONTROL"));
        // 幂等：重复 finalize（例如兜底 Crash）被忽略。
        assert!(engine
            .finalize_state_for_run(run1, super::StopReason::Crash, true)
            .is_none());

        // P1-04：启动 run2 后，旧 run1 不得写入错误或终结 run2。
        let (run2, sid2, _) = engine
            .claim_start_slot(
                Platform::Bilibili,
                None,
                root.join("p2"),
                &super::VideoConfig::default(),
                None,
                false,
            )
            .expect("claim run 2");
        assert_ne!(run1, run2);
        assert_ne!(sid1, sid2);
        engine.set_runtime_error_for_run(run1, "STALE_ERR", "should not leak");
        assert_eq!(engine.snapshot().error_code, None);
        assert!(!engine.comment_run_active(run1));
        assert!(engine.comment_run_active(run2));
        assert!(engine
            .finalize_state_for_run(run1, super::StopReason::Crash, true)
            .is_none());
        assert!(engine.snapshot().running);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn p1_01_live_comment_authorization_upgrade_blocked_and_revocation() {
        let root = std::env::temp_dir().join(format!(
            "maltese-p1-01-auth-{}",
            super::now_seconds()
        ));
        let engine = Arc::new(super::SessionEngine::new_for_test(&root));

        // 缺少当次 liveCommentConfirmation 时，即使请求 comment_dry_run=false 也必须降回预演。
        let patch_without_confirm = super::VideoConfigPatch {
            auto_comment: Some(true),
            comment_dry_run: Some(false),
            ..Default::default()
        };
        let (cfg_no_confirm, _, _, live_no_confirm) = engine
            .try_prepare_start(Platform::Douyin, Some(&patch_without_confirm), None)
            .expect("prepare without confirmation");
        assert!(!live_no_confirm);
        assert!(cfg_no_confirm.comment_dry_run);

        // 确认绑定的平台与当前启动平台不一致时，拒绝授予实发权限。
        let wrong_platform_confirm = super::VideoConfigPatch {
            auto_comment: Some(true),
            comment_dry_run: Some(false),
            live_comment_confirmation: Some(crate::video::config::LiveCommentConfirmation {
                confirmed: true,
                platform: Platform::Bilibili,
                account_id: None,
            }),
            ..Default::default()
        };
        let (cfg_wrong_plat, _, _, live_wrong_plat) = engine
            .try_prepare_start(Platform::Douyin, Some(&wrong_platform_confirm), None)
            .expect("prepare wrong platform");
        assert!(!live_wrong_plat);
        assert!(cfg_wrong_plat.comment_dry_run);

        // 仅当平台和账号完全匹配时授予本轮实发权限。
        let acc = engine
            .accounts
            .lock()
            .expect("accounts")
            .create(
                Platform::Douyin,
                "测试抖音号".to_string(),
                "".to_string(),
                "温柔".to_string(),
                "分享".to_string(),
                root.join("acc_prof"),
            )
            .expect("create account");
        let matching_confirm = super::VideoConfigPatch {
            auto_comment: Some(true),
            comment_dry_run: Some(false),
            live_comment_confirmation: Some(crate::video::config::LiveCommentConfirmation {
                confirmed: true,
                platform: Platform::Douyin,
                account_id: Some(acc.id.clone()),
            }),
            ..Default::default()
        };
        let (cfg_ok, acc_ok, _, live_ok) = engine
            .try_prepare_start(Platform::Douyin, Some(&matching_confirm), Some(&acc.id))
            .expect("prepare matching confirm");
        assert!(live_ok);
        assert!(!cfg_ok.comment_dry_run);

        let (run_id, _, _) = engine
            .claim_start_slot(
                Platform::Douyin,
                acc_ok.as_ref().map(|a| a.id.clone()),
                root.join("acc_prof"),
                &cfg_ok,
                None,
                live_ok,
            )
            .expect("claim authorized live run");
        assert!(engine.live_comment_permitted(run_id, Platform::Douyin, Some(&acc.id)));
        assert!(!engine.live_comment_permitted(run_id, Platform::Bilibili, Some(&acc.id)));
        assert!(!engine.live_comment_permitted(run_id, Platform::Douyin, Some("other-acc")));

        // 普通 update_config 撤销实发（开启预演）：立即生效且后续不能再次在运行中升级回来。
        let revoked_cfg = engine
            .update_config(&super::VideoConfigPatch {
                comment_dry_run: Some(true),
                ..Default::default()
            })
            .expect("revoke dry_run=true allowed");
        assert!(revoked_cfg.comment_dry_run);
        assert!(!engine.live_comment_permitted(run_id, Platform::Douyin, Some(&acc.id)));

        let upgrade_err = engine.update_config(&super::VideoConfigPatch {
            comment_dry_run: Some(false),
            ..Default::default()
        });
        assert!(upgrade_err.is_err());
        assert!(!engine.live_comment_permitted(run_id, Platform::Douyin, Some(&acc.id)));

        // 用未授权的运行会话测试关闭 autoComment 权限升级同样被拒。
        assert!(engine
            .finalize_state_for_run(run_id, super::StopReason::UserStop, false)
            .is_some());
        assert!(engine.mark_ended_for_run(run_id));
        let (run2, _, _) = engine
            .claim_start_slot(
                Platform::Douyin,
                None,
                root.join("p2"),
                &super::VideoConfig::default(),
                None,
                false,
            )
            .expect("claim dry-run session");
        assert!(!engine.live_comment_permitted(run2, Platform::Douyin, None));
        assert!(engine
            .update_config(&super::VideoConfigPatch {
                auto_comment: Some(true),
                ..Default::default()
            })
            .is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn p1_02_exact_text_matching_and_exec_mutex() {
        assert!(super::comment_exact_normalized_match(
            "这只小狗好可爱！",
            "这只小狗好可爱"
        ));
        assert!(!super::comment_exact_normalized_match(
            "这只小狗",
            "这只小狗好可爱"
        ));
        assert!(!super::comment_in_text(
            "路人甲：这只小狗真有精神啊",
            "这只小狗真有精神啊！今天也在认真看视频"
        ));
        assert!(super::comment_in_text(
            "一只小鸡毛：这只小狗真有精神啊！今天也在认真看视频。",
            "这只小狗真有精神啊！今天也在认真看视频"
        ));

        let root = std::env::temp_dir().join(format!(
            "maltese-p1-02-mutex-{}",
            super::now_seconds()
        ));
        let engine = super::SessionEngine::new_for_test(&root);
        let g1 = engine.comment_exec_lock.try_lock();
        assert!(g1.is_ok());
        assert!(engine.comment_exec_lock.try_lock().is_err());
        drop(g1);
        assert!(engine.comment_exec_lock.try_lock().is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn p1_04_comment_wait_deadline_and_abort() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("runtime");
        rt.block_on(async {
            let stop = std::sync::atomic::AtomicBool::new(false);
            let run_id_ref = std::sync::atomic::AtomicU64::new(5);
            let notify = tokio::sync::Notify::new();
            let (_tx, mut rx) = tokio::sync::oneshot::channel::<()>();

            // 到截止时间未收到信号 -> TimedOut
            let timed_out = super::wait_for_comment_signal_with_deadline(
                &stop,
                &run_id_ref,
                5,
                &mut rx,
                &notify,
                std::time::Duration::from_millis(25),
            )
            .await;
            assert_eq!(timed_out, super::CommentWaitOutcome::TimedOut);

            // 收到 stop + notify_waiters -> 立刻 Aborted
            let stop_ref = &stop;
            stop_ref.store(true, std::sync::atomic::Ordering::SeqCst);
            notify.notify_waiters();
            let aborted = super::wait_for_comment_signal_with_deadline(
                &stop,
                &run_id_ref,
                5,
                &mut rx,
                &notify,
                std::time::Duration::from_secs(5),
            )
            .await;
            assert_eq!(aborted, super::CommentWaitOutcome::Aborted);
        });
    }

    #[test]
    fn p1_05_readback_vetoes_and_attempt_unverified() {
        let comment = "这段剪辑节奏太丝滑啦";
        let before = serde_json::json!({
            "docId": "https://www.douyin.com/video/7712460892672621989|1000",
            "href": "https://www.douyin.com/video/7712460892672621989",
            "editorFound": true,
            "editorText": comment,
            "totalItems": 6,
            "replyItems": [
                { "index": 0, "text": "前排打卡" },
                { "index": 1, "text": "这段剪辑节奏" }
            ]
        });
        let valid_after = serde_json::json!({
            "docId": "https://www.douyin.com/video/7712460892672621989|1000",
            "href": "https://www.douyin.com/video/7712460892672621989",
            "loggedIn": true,
            "risk": false,
            "editorFound": true,
            "editorText": "",
            "totalItems": 7,
            "replyItems": [
                { "index": 0, "text": "前排打卡", "author": "路人A", "timeText": "1小时前", "commentId": "c1" },
                { "index": 6, "text": format!("小鸡毛\n{comment}\n刚刚"), "author": "小鸡毛", "timeText": "刚刚", "commentId": "c7", "isSelf": true }
            ]
        });
        let base_ctx = super::ReadbackContext {
            platform: Some(Platform::Douyin),
            expected_id: "video:7712460892672621989",
            bound_doc_id: "https://www.douyin.com/video/7712460892672621989|1000",
            expected_nickname: "小鸡毛",
            unique_receipt_id: "",
            veto_reason: false,
        };
        let ok = super::verify_comment_readback_with_context(&base_ctx, Some(&before), &valid_after, comment);
        assert!(ok.verified);
        assert_eq!(ok.matched_index, Some(6));

        // 1) 缺失前照且无唯一 rpid 回执 -> 严禁判真
        let no_baseline = super::verify_comment_readback_with_context(&base_ctx, None, &valid_after, comment);
        assert!(!no_baseline.verified);
        // 有唯一回执 rpid 时允许通过（仍受其余否决门限制）
        let with_receipt = super::ReadbackContext { unique_receipt_id: "c7", ..base_ctx };
        assert!(super::verify_comment_readback_with_context(&with_receipt, None, &valid_after, comment).verified);

        // 2) 未找到绑定编辑器 -> 否决
        let mut missing_editor = valid_after.clone();
        missing_editor["editorFound"] = serde_json::json!(false);
        assert!(!super::verify_comment_readback_with_context(&base_ctx, Some(&before), &missing_editor, comment).verified);

        // 3) 空 URL / docId 不一致 / veto_reason -> 否决
        let mut empty_href = valid_after.clone();
        empty_href["href"] = serde_json::json!("");
        let empty_v = super::verify_comment_readback_with_context(&base_ctx, Some(&before), &empty_href, comment);
        assert!(!empty_v.verified && empty_v.page_changed);

        let wrong_doc_ctx = super::ReadbackContext {
            bound_doc_id: "https://www.douyin.com/video/7712460892672621989|9999",
            ..base_ctx
        };
        assert!(!super::verify_comment_readback_with_context(&wrong_doc_ctx, Some(&before), &valid_after, comment).verified);

        let veto_ctx = super::ReadbackContext { veto_reason: true, ..base_ctx };
        assert!(!super::verify_comment_readback_with_context(&veto_ctx, Some(&before), &valid_after, comment).verified);

        // 4) 风控或未登录 -> 否决
        let mut logged_out = valid_after.clone();
        logged_out["loggedIn"] = serde_json::json!(false);
        assert!(!super::verify_comment_readback_with_context(&base_ctx, Some(&before), &logged_out, comment).verified);

        // 5) 陈旧时间或他人评论 -> 否决
        let mut stale_item = valid_after.clone();
        stale_item["replyItems"][1]["timeText"] = serde_json::json!("3天前");
        assert!(!super::verify_comment_readback_with_context(&base_ctx, Some(&before), &stale_item, comment).verified);

        let mut other_author = valid_after.clone();
        other_author["replyItems"][1]["author"] = serde_json::json!("别人");
        other_author["replyItems"][1]["isSelf"] = serde_json::json!(false);
        assert!(!super::verify_comment_readback_with_context(&base_ctx, Some(&before), &other_author, comment).verified);
    }

    #[test]
    fn p1_07_url_guard_account_binding_and_port_ownership() {
        // 协议相对、http、伪造后缀域名与跨站视频 ID 一律拦截
        assert!(!Platform::Douyin.matches_url("//evil.com/video/7712460892672621989"));
        assert!(!Platform::Douyin.matches_url("http://www.douyin.com/video/7712460892672621989"));
        assert!(!Platform::Douyin.matches_url("https://douyin.com.evil.com/video/7712460892672621989"));
        assert!(!super::is_safe_navigation_url(
            "https://www.bilibili.com/video/BV1xx411c7mD",
            Platform::Douyin,
            "BV1xx411c7mD"
        ));
        assert!(!super::is_safe_fallback_url("http://www.douyin.com/jingxuan", Platform::Douyin));
        assert!(super::is_safe_fallback_url("https://www.douyin.com/jingxuan", Platform::Douyin));
        assert!(!super::is_safe_navigation_url(
            "https://www.douyin.com/video/7712460892672621989?previous_page=main",
            Platform::Douyin,
            "7712460892672621989"
        ));
        assert!(super::is_safe_navigation_url(
            "https://www.douyin.com/video/7712460892672621989?previous_page=main",
            Platform::Douyin,
            "video:7712460892672621989"
        ));

        // 未知显式 account_id 拒绝启动，绝不退回默认档案
        let root = std::env::temp_dir().join(format!(
            "maltese-p1-07-account-{}",
            super::now_seconds()
        ));
        let engine = Arc::new(super::SessionEngine::new_for_test(&root));
        let err = engine
            .try_prepare_start(Platform::Douyin, None, Some("missing-account-id"))
            .expect_err("unknown explicit account must fail");
        assert_eq!(err.code, "ACCOUNT_NOT_FOUND");

        // 9333..9338 端口所有权：只允许关闭明确归属 expected_profile 的实例，未知进程绝不盲杀
        let own_profile = root.join("profile-own");
        let other_profile = root.join("profile-other");
        let procs = vec![
            super::browser::DebugBrowserProcess {
                pid: 1001,
                port: 9334,
                user_data_dir: own_profile.to_string_lossy().into_owned(),
            },
            super::browser::DebugBrowserProcess {
                pid: 1002,
                port: 9335,
                user_data_dir: other_profile.to_string_lossy().into_owned(),
            },
        ];
        assert!(super::browser::port_belongs_to_profile(9334, &own_profile, None, &procs));
        assert!(!super::browser::port_belongs_to_profile(9335, &own_profile, None, &procs));
        assert!(!super::browser::port_belongs_to_profile(9336, &own_profile, None, &procs));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn p1_08_storage_and_diagnostic_sanitization() {
        let root = std::env::temp_dir().join(format!(
            "maltese-p1-08-sanitize-{}",
            super::now_seconds()
        ));
        let store = super::StoreHandle::new(root.clone());

        let mut sess =
            super::VideoSession::new("sess-sanitize".to_string(), Platform::Xiaohongshu, 1000);
        sess.items.push(super::ContentItem {
            item_key: "xhs:65f00112233".to_string(),
            platform: Some(Platform::Xiaohongshu),
            title: "测试笔记".to_string(),
            author: Some("博主".to_string()),
            duration_seconds: Some(30),
            position_seconds: 12,
            completion_percent: Some(40),
            cover_url: Some("https://sns-img.xhscdn.com/pic.jpg?xsec_token=SECRET_COVER".to_string()),
            image_urls: vec!["https://sns-img.xhscdn.com/p2.jpg?xsec_token=SECRET_IMG".to_string()],
            canonical_url: Some("https://www.xiaohongshu.com/explore/65f00112233?xsec_token=SECRET_URL#frag".to_string()),
            source_confidence: 1.0,
            xsec_token: Some("SECRET_MEM_TOKEN".to_string()),
            ..Default::default()
        });
        sess.comments.push(super::SessionComment {
            text: "很好看".to_string(),
            url: "https://www.xiaohongshu.com/explore/65f00112233?xsec_token=SECRET_COMMENT".to_string(),
            title: "测试笔记".to_string(),
            dry_run: true,
            verified: false,
            at: 1001,
        });
        store.save_session(&sess);

        let loaded = store.get_session("sess-sanitize").expect("session saved");
        assert!(loaded.items[0].xsec_token.is_none());
        assert_eq!(
            loaded.items[0].canonical_url.as_deref(),
            Some("https://www.xiaohongshu.com/explore/65f00112233")
        );
        assert_eq!(
            loaded.items[0].cover_url.as_deref(),
            Some("https://sns-img.xhscdn.com/pic.jpg")
        );
        assert_eq!(loaded.comments[0].url, "https://www.xiaohongshu.com/explore/65f00112233");

        let disk_raw = std::fs::read_to_string(
            root.join("sessions").join("1970-01").join("sess-sanitize.json"),
        )
        .expect("read session file");
        assert!(!disk_raw.contains("SECRET_"));
        assert!(!disk_raw.contains("xsec_token"));

        store.log(super::DiagnosticEntry {
            at: 1002,
            session_id: Some("sess-sanitize".to_string()),
            channel: Some(super::ChannelType::Cdp),
            level: "info".to_string(),
            code: "COMMENT_SUBMIT_DEBUG".to_string(),
            message: "url=https://www.xiaohongshu.com/explore/65f00112233?xsec_token=SECRET_LOG docHtml=<div>leak</div> diag={\"raw\":1}".to_string(),
        });
        let logs = store.diagnostics(10);
        assert_eq!(logs.len(), 1);
        assert!(!logs[0].message.contains("SECRET_LOG"));
        assert!(!logs[0].message.contains("<div>leak</div>"));
        assert!(!logs[0].message.contains("diag={"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
