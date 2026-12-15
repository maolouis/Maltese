//! 刷视频插件的数据模型。
//!
//! 这里只放可序列化的数据结构，不依赖 Tauri / Win32 / 网络。

use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

use super::douyin::DouyinDetailKind;

pub const SCHEMA_VERSION: u32 = 1;

pub fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Bilibili,
    Douyin,
    Xiaohongshu,
}

impl Platform {
    pub fn as_str(self) -> &'static str {
        match self {
            Platform::Bilibili => "bilibili",
            Platform::Douyin => "douyin",
            Platform::Xiaohongshu => "xiaohongshu",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_lowercase().as_str() {
            "bilibili" => Some(Platform::Bilibili),
            "douyin" => Some(Platform::Douyin),
            "xiaohongshu" | "xhs" | "redbook" => Some(Platform::Xiaohongshu),
            _ => None,
        }
    }

    pub fn feed_url(self) -> &'static str {
        match self {
            Platform::Bilibili => "https://www.bilibili.com/",
            Platform::Douyin => "https://www.douyin.com/",
            Platform::Xiaohongshu => "https://www.xiaohongshu.com/explore",
        }
    }

    pub fn allowed_hosts(self) -> &'static [&'static str] {
        match self {
            Platform::Bilibili => &["bilibili.com", "www.bilibili.com", "m.bilibili.com"],
            Platform::Douyin => &["douyin.com", "www.douyin.com", "m.douyin.com"],
            Platform::Xiaohongshu => &["xiaohongshu.com", "www.xiaohongshu.com", "m.xiaohongshu.com"],
        }
    }

    /// 严格解析 HTTPS 主机名（小写、去端口、拒绝 HTTP / userinfo / 非法字符），校验是否属于该平台。
    pub fn matches_url(self, url: &str) -> bool {
        let Some(host) = parse_https_host(url) else {
            return false;
        };
        self.allowed_hosts().iter().any(|allowed| *allowed == host)
    }
}

/// 解析 `https://` URL 的 host（小写、去端口），拒绝 `http://`、`@` userinfo 与空白/反斜杠。
pub fn parse_https_host(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let rest = trimmed.strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("HTTPS://"))?;
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host = authority.split(':').next()?.trim().to_ascii_lowercase();
    if host.is_empty()
        || host.contains('\\')
        || host.contains(' ')
        || host.starts_with('.')
        || host.ends_with('.')
    {
        return None;
    }
    Some(host)
}

/// 剥离 URL 中的 userinfo、`?query` 与 `#fragment`，用于持久化与日志脱敏。
pub fn sanitize_url_for_storage(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_frag = trimmed.split('#').next().unwrap_or(trimmed);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    if let Some((scheme, rest)) = without_query.split_once("://") {
        let (authority, tail) = match rest.split_once('/') {
            Some((auth, path)) => (auth, format!("/{path}")),
            None => (rest, String::new()),
        };
        let clean_auth = authority.rsplit('@').next().unwrap_or(authority);
        return format!("{scheme}://{clean_auth}{tail}");
    }
    without_query.to_string()
}

/// 清洗诊断日志文本：剥离 URL 查询参数/fragment、原始 HTML 标签与任意诊断对象快照。
pub fn sanitize_diagnostic_message(message: &str) -> String {
    let mut cleaned_tokens = Vec::new();
    for raw_token in message.split_whitespace() {
        let lower = raw_token.to_ascii_lowercase();
        if lower.starts_with("html=")
            || lower.starts_with("dochtml=")
            || lower.starts_with("buttonhtml=")
            || lower.starts_with("diag={")
        {
            cleaned_tokens.push(
                raw_token
                    .split('=')
                    .next()
                    .map(|k| format!("{k}=[redacted]"))
                    .unwrap_or_else(|| "[redacted]".to_string()),
            );
            continue;
        }
        let mut token = raw_token.to_string();
        if lower.contains("http://") || lower.contains("https://") {
            if let Some((prefix, url_part)) = token.split_once("http://").or_else(|| token.split_once("https://")) {
                let scheme = if lower.contains("https://") { "https://" } else { "http://" };
                token = format!("{prefix}{}", sanitize_url_for_storage(&format!("{scheme}{url_part}")));
            }
        } else if token.contains("xsec_token=") {
            token = token.split('?').next().unwrap_or("[redacted]").to_string();
        }
        // 剥离简单尖括号 HTML 片段。
        if token.contains('<') && token.contains('>') {
            token = "[html-redacted]".to_string();
        }
        cleaned_tokens.push(token);
    }
    cleaned_tokens.join(" ")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Idle,
    Preparing,
    AwaitingLogin,
    Collecting,
    UserTakeover,
    Digesting,
    Ended,
    Interrupted,
    Blocked,
    Stopped,
}

impl Default for Phase {
    fn default() -> Self {
        Phase::Idle
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StopReason {
    UserStop,
    DurationLimit,
    ItemLimit,
    BrowserClosed,
    SleepInterrupt,
    RiskControl,
    LeftRecommendFeed,
    Crash,
    TakeoverTimeout,
    /// 专用浏览器没启动起来 / CDP 端口不通（QA U1/U5：不再笼统记成 crash）。
    BrowserUnavailable,
    /// 页面要求登录或停在登录墙（QA U5）。
    LoginRequired,
    /// 页面能打开但解析不到内容（选择器失效 / 未加载完，QA U5）。
    ParseFailed,
    /// 璇存槑琛ヨ揣澶氭涓嶅瓨鍦ㄥ€欓€夛紝灏忕粍姝ｅ父缁撴潫鑰屼笉鏄穿婧冦€?
    NoCandidates,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Capability {
    Full,
    Enhanced,
    Basic,
}

impl Default for Capability {
    fn default() -> Self {
        Capability::Basic
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChannelType {
    Cdp,
    Extension,
    Uia,
    Smtc,
    WindowTitle,
}

impl Default for ChannelType {
    fn default() -> Self {
        ChannelType::WindowTitle
    }
}

impl ChannelType {
    pub fn as_str(self) -> &'static str {
        match self {
            ChannelType::Cdp => "cdp",
            ChannelType::Extension => "extension",
            ChannelType::Uia => "uia",
            ChannelType::Smtc => "smtc",
            ChannelType::WindowTitle => "windowTitle",
        }
    }

    pub fn confidence(self) -> f32 {
        match self {
            ChannelType::Cdp | ChannelType::Extension => 1.0,
            ChannelType::Smtc => 0.6,
            ChannelType::Uia => 0.5,
            ChannelType::WindowTitle => 0.3,
        }
    }

    pub fn capability(self) -> Capability {
        match self {
            ChannelType::Cdp | ChannelType::Extension => Capability::Full,
            ChannelType::Uia => Capability::Enhanced,
            ChannelType::Smtc | ChannelType::WindowTitle => Capability::Basic,
        }
    }

    pub fn degraded_reason(self) -> Option<String> {
        match self {
            ChannelType::Cdp | ChannelType::Extension => None,
            ChannelType::Uia => Some("只能读标题与部分文本，无法判断完成度与互动".to_string()),
            ChannelType::Smtc => {
                Some("有标题/进度/时长，但无作者标签与互动，不能给强兴趣结论".to_string())
            }
            ChannelType::WindowTitle => Some("只能读标题，无法判断完成度，不作兴趣结论".to_string()),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FailureReason {
    ParserMismatch,
    ChannelTimeout,
    ChannelUnstable,
    LoginRequired,
    RiskControl,
    LeftRecommendFeed,
    BrowserUnavailable,
    PortBusy,
    NavigationFailed,
    NoResponse,
    StartFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InterestLevel {
    Strong,
    Weak,
    Discard,
    Blocked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SignalKind {
    CompletionHigh,
    CompletionMid,
    WatchSubstantial,
    Rewatch,
    SeekBack,
    Like,
    Favorite,
    CoinShare,
    CommentArea,
    AuthorClick,
    ProfileMatch,
    QuickSkip,
    AuthorQuickSkip,
    NegativeTag,
}

impl SignalKind {
    pub fn default_weight(self) -> i32 {
        match self {
            SignalKind::CompletionHigh => 20,
            SignalKind::CompletionMid => 10,
            SignalKind::WatchSubstantial => 10,
            SignalKind::Rewatch => 15,
            SignalKind::SeekBack => 8,
            SignalKind::Like => 25,
            SignalKind::Favorite => 30,
            SignalKind::CoinShare => 30,
            SignalKind::CommentArea => 8,
            SignalKind::AuthorClick => 10,
            SignalKind::ProfileMatch => 15,
            SignalKind::QuickSkip => -30,
            SignalKind::AuthorQuickSkip => -20,
            SignalKind::NegativeTag => -40,
        }
    }

    pub fn evidence(self) -> &'static str {
        match self {
            SignalKind::CompletionHigh => "看到接近片尾",
            SignalKind::CompletionMid => "看完大半",
            SignalKind::WatchSubstantial => "有实质观看",
            SignalKind::Rewatch => "主动回看",
            SignalKind::SeekBack => "回拖进度反复看",
            SignalKind::Like => "点了赞",
            SignalKind::Favorite => "收藏了",
            SignalKind::CoinShare => "投币或分享",
            SignalKind::CommentArea => "在评论区停留",
            SignalKind::AuthorClick => "点了同作者或同话题",
            SignalKind::ProfileMatch => "与你的偏好重合",
            SignalKind::QuickSkip => "很快划过",
            SignalKind::AuthorQuickSkip => "连续划过同一作者",
            SignalKind::NegativeTag => "命中不想看的标签",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DigestGenerator {
    Model,
    Template,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DigestStatus {
    Generated,
    Delivered,
    Pending,
    Dropped,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeliveryStatus {
    Delivered,
    BubbleOnly,
    Pending,
    Dropped,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeliveryChannel {
    Chat,
    Bubble,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterestSignal {
    pub kind: SignalKind,
    pub weight: i32,
    pub evidence: String,
    pub confidence: f32,
    pub occurred_at: u64,
}

impl InterestSignal {
    pub fn new(kind: SignalKind, confidence: f32, occurred_at: u64) -> Self {
        Self {
            kind,
            weight: kind.default_weight(),
            evidence: kind.evidence().to_string(),
            confidence,
            occurred_at,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterestVerdict {
    pub raw_score: i32,
    pub final_score: i32,
    pub level: Option<InterestLevel>,
    pub blocked: bool,
    pub reasons: Vec<String>,
}

/// 小红书笔记类型（图文 / 视频）；其它平台为 None。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoteType {
    Image,
    Video,
}

impl NoteType {
    pub fn as_str(self) -> &'static str {
        match self {
            NoteType::Image => "image",
            NoteType::Video => "video",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_lowercase().as_str() {
            "image" | "normal" | "图文" => Some(NoteType::Image),
            "video" | "视频" => Some(NoteType::Video),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentItem {
    pub item_key: String,
    pub cluster_key: String,
    pub platform: Option<Platform>,
    pub title: String,
    /// 视频详情页提取到的简介或正文片段，用于小狗理解内容和生成评论。
    #[serde(default)]
    pub description: String,
    pub author: Option<String>,
    pub duration_seconds: Option<u64>,
    pub watched_seconds: u64,
    pub position_seconds: u64,
    pub completion_percent: Option<u32>,
    pub tags: Vec<String>,
    pub canonical_url: Option<String>,
    /// 小红书图片直链（仅记录 URL，不下载/不转存；防盗链详情见 docs）。
    #[serde(default)]
    pub image_urls: Vec<String>,
    /// 小红书笔记类型：image / video；其它平台 None。
    #[serde(default)]
    pub note_type: Option<NoteType>,
    /// 抖音详情类型：video（`/video/<id>`）/ note（`/note/<id>`）；其它平台 None。
    ///
    /// 旧会话没有这个字段，按 None 反序列化；与 `note_type` 是两套语义，不共用。
    #[serde(default)]
    pub detail_kind: Option<DouyinDetailKind>,
    #[serde(default)]
    pub like_count: Option<u64>,
    #[serde(default)]
    pub collect_count: Option<u64>,
    /// 发布时间（unix 秒；页面只能拿到日期时按 0 点估算）。
    #[serde(default)]
    pub published_at: Option<u64>,
    /// 访问该笔记的令牌只允许内存保留，绝不序列化落盘。
    #[serde(default, skip_serializing)]
    pub xsec_token: Option<String>,
    #[serde(default)]
    pub cover_url: Option<String>,
    pub source_confidence: f32,
    pub filtered: bool,
    pub filter_reason: Option<String>,
    pub signals: Vec<InterestSignal>,
    pub verdict: Option<InterestVerdict>,
    pub visits: u32,
    pub first_seen_at: u64,
    pub last_seen_at: u64,
}

impl ContentItem {
    pub fn completion_percent(&self) -> Option<u32> {
        let duration = self.duration_seconds?;
        if duration == 0 {
            return None;
        }
        let percent = (self.position_seconds as f64 / duration as f64 * 100.0).round();
        Some(percent.clamp(0.0, 100.0) as u32)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestItem {
    pub item_key: String,
    pub title: String,
    pub author: Option<String>,
    pub platform: Platform,
    pub duration_seconds: Option<u64>,
    pub why_line: String,
    pub cluster_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Digest {
    pub session_id: String,
    pub theme_line: Option<String>,
    pub generator: DigestGenerator,
    pub status: DigestStatus,
    pub total_chars: u32,
    pub created_at: u64,
    pub items: Vec<DigestItem>,
    /// 小狗看完这一轮的第一人称感悟（只给主人看，不进待投递正文）。
    #[serde(default)]
    pub reflection: Option<String>,
    /// 感悟来源：model（模型生成）/ template（按情绪降级模板）。
    #[serde(default)]
    pub reflection_source: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestDraft {
    pub session_id: String,
    pub theme_line: Option<String>,
    pub generator: DigestGenerator,
    pub items: Vec<DigestItem>,
    #[serde(default)]
    pub total_chars: u32,
}

impl Default for DigestGenerator {
    fn default() -> Self {
        DigestGenerator::Template
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoSession {
    pub session_id: String,
    pub platform: Platform,
    /// 小狗档案编号。旧会话可能缺失，不能用它判定平台登录态。
    #[serde(default)]
    pub account_id: Option<String>,
    pub started_at: u64,
    pub ended_at: Option<u64>,
    pub stop_reason: Option<StopReason>,
    pub channel_capability: Capability,
    pub item_count: u32,
    pub strong_count: u32,
    pub filtered_count: u32,
    pub error_code: Option<String>,
    pub schema_version: u32,
    pub items: Vec<ContentItem>,
    pub digest: Option<Digest>,
    /// 本轮发过/预演过的评论（旧会话没有这个字段，默认空）。
    #[serde(default)]
    pub comments: Vec<SessionComment>,
}

impl VideoSession {
    pub fn new(session_id: String, platform: Platform, started_at: u64) -> Self {
        Self {
            session_id,
            platform,
            account_id: None,
            started_at,
            ended_at: None,
            stop_reason: None,
            channel_capability: Capability::Basic,
            item_count: 0,
            strong_count: 0,
            filtered_count: 0,
            error_code: None,
            schema_version: SCHEMA_VERSION,
            items: Vec::new(),
            digest: None,
            comments: Vec::new(),
        }
    }
}

/// 一条自动评论记录（历史详情里展示「这轮给哪个视频评论了什么」）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionComment {
    pub text: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    /// true = 只预演，没真发。
    #[serde(default)]
    pub dry_run: bool,
    /// 发出后是否在评论区回读到。
    #[serde(default)]
    pub verified: bool,
    pub at: u64,
}

impl Default for Platform {
    fn default() -> Self {
        Platform::Bilibili
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub platform: Platform,
    /// 小狗档案编号。旧索引没有这个字段时保留为空。
    #[serde(default)]
    pub account_id: Option<String>,
    pub started_at: u64,
    pub ended_at: Option<u64>,
    pub stop_reason: Option<StopReason>,
    pub item_count: u32,
    pub strong_count: u32,
    pub filtered_count: u32,
    /// 本轮评论数（旧索引没有这个字段，默认 0）。
    #[serde(default)]
    pub comment_count: u32,
    /// 是否已生成摘要（UI 用来显示「有小结」角标，旧数据默认 false）。
    #[serde(default)]
    pub has_digest: bool,
    /// 是否还有待投递小结（UI 用来显示「待投递」角标）。
    #[serde(default)]
    pub has_pending: bool,
    pub error_code: Option<String>,
    pub delivery_status: Option<DeliveryStatus>,
}

impl From<&VideoSession> for SessionSummary {
    fn from(session: &VideoSession) -> Self {
        Self {
            session_id: session.session_id.clone(),
            platform: session.platform,
            account_id: session.account_id.clone(),
            started_at: session.started_at,
            ended_at: session.ended_at,
            stop_reason: session.stop_reason,
            item_count: session.item_count,
            strong_count: session.strong_count,
            filtered_count: session.filtered_count,
            comment_count: session.comments.len() as u32,
            has_digest: session.digest.is_some(),
            has_pending: false,
            error_code: session.error_code.clone(),
            delivery_status: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagSource {
    pub tag: String,
    pub session_id: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProfile {
    pub positive_tags: Vec<String>,
    pub negative_tags: Vec<String>,
    pub preferred_authors: Vec<String>,
    pub sources: Vec<TagSource>,
    pub updated_at: u64,
    pub schema_version: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryRecord {
    pub session_id: String,
    pub delivered_at: u64,
    pub channels: Vec<DeliveryChannel>,
    pub item_keys: Vec<String>,
    pub cluster_keys: Vec<String>,
    pub status: DeliveryStatus,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryOutcome {
    pub status: DeliveryStatus,
    pub channels: Vec<DeliveryChannel>,
    pub at: u64,
}

impl Default for DeliveryStatus {
    fn default() -> Self {
        DeliveryStatus::Pending
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelState {
    #[serde(rename = "type")]
    pub channel_type: ChannelType,
    pub capability: Capability,
    pub last_success_at: Option<u64>,
    pub failure_reason: Option<FailureReason>,
    pub retry_count: u32,
    pub degraded_reason: Option<String>,
}

impl Default for ChannelState {
    fn default() -> Self {
        Self {
            channel_type: ChannelType::WindowTitle,
            capability: Capability::Basic,
            last_success_at: None,
            failure_reason: None,
            retry_count: 0,
            degraded_reason: ChannelType::WindowTitle.degraded_reason(),
        }
    }
}

impl ChannelState {
    pub fn for_type(channel_type: ChannelType) -> Self {
        Self {
            channel_type,
            capability: channel_type.capability(),
            last_success_at: None,
            failure_reason: None,
            retry_count: 0,
            degraded_reason: channel_type.degraded_reason(),
        }
    }

    /// 平台能力矩阵：抖音目前只把 CDP（候选、详情、登录/风控、评论回读）声明为 full，
    /// 其他尚未接入的通道保守降级为 basic。
    pub fn for_platform(platform: Platform, channel_type: ChannelType) -> Self {
        let mut state = Self::for_type(channel_type);
        if platform == Platform::Douyin && channel_type != ChannelType::Cdp {
            state.capability = Capability::Basic;
            state.degraded_reason = Some("抖音仅 CDP 通道支持详情与评论回读".to_string());
        }
        state
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticEntry {
    pub at: u64,
    pub session_id: Option<String>,
    pub channel: Option<ChannelType>,
    pub level: String,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClearScope {
    Sessions,
    Profile,
    Deliveries,
    Logs,
    All,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearReport {
    pub scope: ClearScope,
    pub removed_bytes: u64,
    pub kept: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_parsing_is_case_insensitive() {
        assert_eq!(Platform::parse("Bilibili"), Some(Platform::Bilibili));
        assert_eq!(Platform::parse(" douyin "), Some(Platform::Douyin));
        assert_eq!(Platform::parse("youtube"), None);
    }

    #[test]
    fn channel_confidence_matches_design() {
        assert_eq!(ChannelType::Cdp.confidence(), 1.0);
        assert_eq!(ChannelType::Smtc.confidence(), 0.6);
        assert_eq!(ChannelType::Uia.confidence(), 0.5);
        assert_eq!(ChannelType::WindowTitle.confidence(), 0.3);
    }

    #[test]
    fn douyin_capability_matrix_is_conservative() {
        assert_eq!(ChannelState::for_platform(Platform::Douyin, ChannelType::Cdp).capability, Capability::Full);
        assert_eq!(ChannelState::for_platform(Platform::Douyin, ChannelType::Extension).capability, Capability::Basic);
        assert!(ChannelState::for_platform(Platform::Douyin, ChannelType::Extension).degraded_reason.is_some());
        assert_eq!(ChannelState::for_platform(Platform::Bilibili, ChannelType::Extension).capability, Capability::Full);
    }

    #[test]
    fn snapshot_serializes_camel_case() {
        let session = VideoSession::new("bili-1".to_string(), Platform::Bilibili, 10);
        let mut value = serde_json::to_value(&session).expect("serialize session");
        assert!(value.get("sessionId").is_some());
        assert!(value.get("channelCapability").is_some());
        assert!(value.get("schemaVersion").is_some());
        assert!(value.get("accountId").is_some());

        value
            .as_object_mut()
            .expect("session object")
            .remove("accountId");
        let legacy: VideoSession = serde_json::from_value(value).expect("legacy session");
        assert_eq!(legacy.account_id, None);
    }
}
