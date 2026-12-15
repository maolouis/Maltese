//! 抖音详情页契约：作品 URL 识别/规范化、作品 ID 与详情类型（视频 / 图文）。
//!
//! 平台边界：
//! - 只有抖音分支调用本模块（`extract::canonical_url`、`extract::is_video_page`、
//!   `queue` 的候选去重与 URL 回填），B 站 `BV`/`av` 与小红书
//!   `/explore/<id>?xsec_token=…` 的规则完全不经过这里；
//! - 抖音图文作品的原始路径是 `/note/<id>`，规范化必须保留该语义，**禁止**改写成
//!   `/video/<id>`（改写会把图文作品导航到错误页面）；
//! - 详情类型使用本模块的 [`DouyinDetailKind`]，与小红书 `NoteType`（image/video
//!   语义）是两套契约，不允许互相转换，也不共用字段。
//!
//! 纯逻辑、无 I/O，便于单测。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

/// 抖音推荐流单批最多接收的候选数。虚拟列表可能在 hydration 中保留大量历史项，
/// 因此这里在平台边界再次限流，避免把不可见的旧项灌入队列。
pub const MAX_FEED_CANDIDATES: usize = 50;

/// 允许的抖音站点。`v.douyin.com` 是短链域名，必须先跳转才能拿到作品 id，
/// 离线规则解析不了，因此不在白名单里（宁可不采，也不猜）。
const DETAIL_HOSTS: [&str; 3] = ["www.douyin.com", "douyin.com", "m.douyin.com"];

/// 作品 id 的位数区间：真实 aweme_id 目前 19 位，前后留余量。
const MIN_ID_DIGITS: usize = 5;
const MAX_ID_DIGITS: usize = 32;

/// 抖音作品详情类型。
///
/// - `Video`：`/video/<id>`，普通视频作品；
/// - `Note`：`/note/<id>`，图文作品（页面上没有 `<video>`，时长天然缺失）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DouyinDetailKind {
    Video,
    Note,
}

impl DouyinDetailKind {
    pub fn as_str(self) -> &'static str {
        match self {
            DouyinDetailKind::Video => "video",
            DouyinDetailKind::Note => "note",
        }
    }

    /// 解析页面脚本/日志里的详情类型（大小写不敏感，兼容中文）。
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_lowercase().as_str() {
            "video" | "视频" => Some(DouyinDetailKind::Video),
            "note" | "图文" => Some(DouyinDetailKind::Note),
            _ => None,
        }
    }

    pub fn path_segment(self) -> &'static str {
        self.as_str()
    }
}

impl std::fmt::Display for DouyinDetailKind {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// 一个抖音作品详情：类型 + 数字 aweme_id。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DouyinRef {
    pub kind: DouyinDetailKind,
    pub id: String,
}

impl DouyinRef {
    pub fn new(kind: DouyinDetailKind, raw_id: &str) -> Option<Self> {
        let id = raw_id.trim();
        if !(MIN_ID_DIGITS..=MAX_ID_DIGITS).contains(&id.len()) {
            return None;
        }
        if !id.chars().all(|ch| ch.is_ascii_digit()) {
            return None;
        }
        Some(Self {
            kind,
            id: id.to_string(),
        })
    }

    /// 队列/去重/itemKey 用的稳定 id：`video:730…` / `note:730…`。
    ///
    /// 带上 kind 是为了让同号 video 与 note 不撞键（两者是不同作品形态，
    /// 混采时必须各自成条）。
    pub fn key(&self) -> String {
        format!("{}:{}", self.kind.as_str(), self.id)
    }

    /// 规范化详情页 URL：保留原始路径语义（`/note/` 不会被改写成 `/video/`）。
    pub fn canonical_url(&self) -> String {
        format!(
            "https://www.douyin.com/{}/{}",
            self.kind.path_segment(),
            self.id
        )
    }
}

/// 去掉 query 与 fragment（对小红书候选链接无影响，本模块只服务抖音）。
fn strip_query_fragment(value: &str) -> &str {
    value
        .split('#')
        .next()
        .unwrap_or(value)
        .split('?')
        .next()
        .unwrap_or("")
}

fn normalize_host(authority: &str) -> String {
    authority
        .rsplit('@')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn host_is_detail_host(authority: &str) -> bool {
    let host = normalize_host(authority);
    DETAIL_HOSTS.iter().any(|allowed| *allowed == host)
}

/// 从绝对 URL / 协议相对 URL / 站内相对路径里取出 path 部分。
/// 绝对地址会校验 host 白名单；相对路径默认已在抖音站内。
fn path_from_input(raw: &str) -> Option<String> {
    let value = strip_query_fragment(raw.trim());
    if value.is_empty() {
        return None;
    }
    let lower = value.to_ascii_lowercase();
    if lower.starts_with("https://") {
        let rest = &value["https://".len()..];
        let (authority, path) = match rest.split_once('/') {
            Some((authority, path)) => (authority, format!("/{path}")),
            None => (rest, "/".to_string()),
        };
        if authority.contains('@') || !host_is_detail_host(authority) {
            return None;
        }
        return Some(path);
    }
    if lower.starts_with("http://") {
        return None;
    }
    if let Some(rest) = value.strip_prefix("//") {
        let (authority, path) = match rest.split_once('/') {
            Some((authority, path)) => (authority, format!("/{path}")),
            None => (rest, "/".to_string()),
        };
        if authority.contains('@') || !host_is_detail_host(authority) {
            return None;
        }
        return Some(path);
    }
    if value.starts_with('/') {
        return Some(value.to_string());
    }
    None
}

/// 解析抖音详情页 URL。
///
/// 只接受 `<host>/video/<digits>` 与 `<host>/note/<digits>`（允许末尾斜杠），
/// 首页、搜索页、用户主页、直播、排行榜、短链等一律返回 `None`。
pub fn parse_detail_url(raw: &str) -> Option<DouyinRef> {
    let path = path_from_input(raw)?;
    let trimmed = path.trim_end_matches('/');
    let rest = trimmed.strip_prefix('/')?;
    if rest.is_empty() {
        return None;
    }
    let mut segments = rest.split('/');
    let kind = DouyinDetailKind::parse(segments.next()?)?;
    let id = segments.next()?;
    if segments.next().is_some() {
        return None;
    }
    DouyinRef::new(kind, id)
}

/// 是否是具体作品详情页（`/video/<digits>` 或 `/note/<digits>`）。
pub fn is_detail_url(raw: &str) -> bool {
    parse_detail_url(raw).is_some()
}

/// 规范化详情页 URL（保留 `/video` / `/note` 原始路径，剥掉 query/fragment）。
pub fn canonical_detail_url(raw: &str) -> Option<String> {
    parse_detail_url(raw).map(|reference| reference.canonical_url())
}

/// 从 URL 取去重 id（`video:730…` / `note:730…`）。
pub fn detail_id_from_url(raw: &str) -> Option<String> {
    parse_detail_url(raw).map(|reference| reference.key())
}

/// 解析 `video:730…` / `note:730…` 形式的去重 id。
pub fn parse_detail_key(value: &str) -> Option<DouyinRef> {
    let (kind, id) = value.trim().split_once(':')?;
    DouyinRef::new(DouyinDetailKind::parse(kind)?, id)
}

/// 由去重 id 还原可导航 URL。
///
/// 裸数字 id 视为视频（兼容旧队列/旧接口）；带 `note:` 前缀的保留图文路径。
pub fn canonical_url_for_id(raw_id: &str) -> Option<String> {
    if let Some(reference) = parse_detail_key(raw_id) {
        return Some(reference.canonical_url());
    }
    DouyinRef::new(DouyinDetailKind::Video, raw_id)
        .map(|reference| reference.canonical_url())
}

/// 采集脚本字段兜底：页面 URL 能解析就用 URL（唯一事实源），否则用脚本给的
/// `detailKind` + `itemId` 组合。
pub fn ref_from_parts(url: &str, detail_kind: &str, item_id: &str) -> Option<DouyinRef> {
    parse_detail_url(url).or_else(|| {
        let kind = DouyinDetailKind::parse(detail_kind)?;
        DouyinRef::new(kind, item_id)
    })
}

fn bare_id(value: &str) -> Option<String> {
    if let Some(reference) = parse_detail_key(value) {
        return Some(reference.id);
    }
    let trimmed = value.trim();
    if (MIN_ID_DIGITS..=MAX_ID_DIGITS).contains(&trimmed.len())
        && trimmed.chars().all(|ch| ch.is_ascii_digit())
    {
        return Some(trimmed.to_string());
    }
    None
}

/// 比较两个抖音 id 是否指向同一作品。
///
/// 两边都带 kind 时严格比较（`video:123` ≠ `note:123`）；任一侧是裸数字时
/// 退化为裸 id 比较，兼容旧队列与外部传入的纯 id。
pub fn ids_match(left: &str, right: &str) -> bool {
    match (parse_detail_key(left), parse_detail_key(right)) {
        (Some(left), Some(right)) => left == right,
        _ => match (bare_id(left), bare_id(right)) {
            (Some(left), Some(right)) => left == right,
            _ => false,
        },
    }
}

/// 写操作与跨页归属校验使用的严格匹配：不允许裸数字跨类型或无类型回退。
pub fn ids_match_strict(left: &str, right: &str) -> bool {
    match (parse_detail_key(left), parse_detail_key(right)) {
        (Some(left), Some(right)) => left == right,
        _ => false,
    }
}

/// 从抖音 feed 的 DOM/hydration 结果中提取详情 URL。
///
/// 脚本只返回公开的 `urls`/`hrefs`/`state` 或 hydration 对象；此处是唯一的
/// 平台校验边界，任何首页、搜索、用户主页、直播和未知路径都会被丢弃。
/// 返回值按 `video:`/`note:` 内容键去重，并限制在 [`MAX_FEED_CANDIDATES`] 内。
pub fn extract_feed_urls(payload: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |raw: &str| {
        if out.len() >= MAX_FEED_CANDIDATES {
            return;
        }
        let Some(reference) = parse_detail_url(raw) else { return };
        if seen.insert(reference.key()) {
            out.push(reference.canonical_url());
        }
    };

    fn walk(value: &Value, add: &mut impl FnMut(&str), budget: &mut usize) {
        if *budget == 0 { return; }
        match value {
            Value::String(raw) => {
                // 只接受完整/站内详情链接，避免把任意 hydration 字符串当成 ID。
                if raw.contains("/video/") || raw.contains("/note/") { add(raw); }
            }
            Value::Array(items) => {
                for item in items { walk(item, add, budget); if *budget == 0 { break; } }
            }
            Value::Object(map) => {
                // hydration 常见字段直接带 URL；其余对象递归但设有预算，防止异常大树。
                for key in ["url", "href", "detailUrl", "detail_url", "videoUrl", "noteUrl"] {
                    if let Some(Value::String(raw)) = map.get(key) { add(raw); }
                }
                for (key, item) in map {
                    if matches!(key.as_str(), "url" | "href" | "detailUrl" | "detail_url" | "videoUrl" | "noteUrl") { continue; }
                    *budget = budget.saturating_sub(1);
                    walk(item, add, budget);
                    if *budget == 0 { break; }
                }
            }
            _ => {}
        }
    }
    let mut budget = 4096usize;
    walk(payload, &mut add, &mut budget);

    // 某些页面只暴露 aweme/note 数字 ID；仅在明确的详情类型字段下补全路径。
    if out.len() < MAX_FEED_CANDIDATES {
        fn typed_ids(value: &Value, kind: DouyinDetailKind, out: &mut Vec<String>, seen: &mut HashSet<String>) {
            if out.len() >= MAX_FEED_CANDIDATES { return; }
            match value {
                Value::Object(map) => {
                    let keys = match kind {
                        DouyinDetailKind::Video => ["videoId", "video_id", "awemeId", "aweme_id"].as_slice(),
                        DouyinDetailKind::Note => ["noteId", "note_id"].as_slice(),
                    };
                    for key in keys {
                        if let Some(Value::String(id)) = map.get(*key) {
                            if let Some(reference) = DouyinRef::new(kind, id) {
                                if seen.insert(reference.key()) { out.push(reference.canonical_url()); }
                            }
                        }
                    }
                    for item in map.values() { typed_ids(item, kind, out, seen); }
                }
                Value::Array(items) => for item in items { typed_ids(item, kind, out, seen); },
                _ => {}
            }
        }
        typed_ids(payload, DouyinDetailKind::Video, &mut out, &mut seen);
        typed_ids(payload, DouyinDetailKind::Note, &mut out, &mut seen);
    }
    out.truncate(MAX_FEED_CANDIDATES);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video::extract::{
        canonical_url, is_video_page, normalize_facts, normalize_value, RawFacts,
    };
    use crate::video::model::Platform;
    use crate::video::queue::{
        canonical_video_url, normalize_video_id, parse_candidates, url_matches_video_id,
    };
    use crate::video::session::{merge_facts, MergeOutcome};

    const VIDEO_ID: &str = "7300000000000000001";
    const NOTE_ID: &str = "7300000000000000002";

    fn raw_detail(kind: &str, id: &str, title: &str, author: &str) -> RawFacts {
        RawFacts {
            item_id: id.to_string(),
            title: title.to_string(),
            author: author.to_string(),
            detail_kind: kind.to_string(),
            duration_seconds: 0,
            position_seconds: 0,
            playing: false,
            visible: true,
            on_feed: false,
            url: format!("https://www.douyin.com/{kind}/{id}?previous_page=app_code_link"),
            ..RawFacts::default()
        }
    }

    #[test]
    fn accepts_video_and_note_detail_urls() {
        let video = parse_detail_url(&format!("https://www.douyin.com/video/{VIDEO_ID}"))
            .expect("video url");
        assert_eq!(video.kind, DouyinDetailKind::Video);
        assert_eq!(video.id, VIDEO_ID);
        assert_eq!(video.key(), format!("video:{VIDEO_ID}"));

        let note = parse_detail_url(&format!("https://www.douyin.com/note/{NOTE_ID}/"))
            .expect("note url");
        assert_eq!(note.kind, DouyinDetailKind::Note);
        assert_eq!(note.id, NOTE_ID);
        assert_eq!(
            note.canonical_url(),
            format!("https://www.douyin.com/note/{NOTE_ID}")
        );

        // 站内相对路径（候选脚本给的就是这种）。
        assert_eq!(
            parse_detail_url(&format!("/note/{NOTE_ID}/")).map(|item| item.kind),
            Some(DouyinDetailKind::Note)
        );
        // 移动端/裸域/协议相对/大写 host 都归一到 www.douyin.com；明文 http 一律拒绝。
        for raw in [
            format!("https://m.douyin.com/video/{VIDEO_ID}"),
            format!("https://douyin.com/video/{VIDEO_ID}"),
            format!("//www.douyin.com/video/{VIDEO_ID}"),
            format!("HTTPS://WWW.DOUYIN.COM/VIDEO/{VIDEO_ID}"),
        ] {
            assert_eq!(
                canonical_detail_url(&raw),
                Some(format!("https://www.douyin.com/video/{VIDEO_ID}")),
                "raw={raw}"
            );
        }
        assert_eq!(
            canonical_detail_url(&format!("http://douyin.com/video/{VIDEO_ID}")),
            None
        );
    }

    #[test]
    fn normalization_strips_query_fragment_and_trailing_slash() {
        let raw = format!(
            "https://www.douyin.com/note/{NOTE_ID}/?previous_page=app_code_link&enter_from=click#reply"
        );
        assert_eq!(
            canonical_detail_url(&raw),
            Some(format!("https://www.douyin.com/note/{NOTE_ID}"))
        );
        // 同一作品的多种写法归一到同一个 id，队列不会重复导航。
        assert_eq!(
            detail_id_from_url(&raw),
            detail_id_from_url(&format!("/note/{NOTE_ID}"))
        );
    }

    #[test]
    fn note_path_is_never_rewritten_to_video() {
        let note = canonical_detail_url(&format!("https://www.douyin.com/note/{NOTE_ID}")).expect("note");
        assert!(note.contains("/note/"));
        assert!(!note.contains("/video/"));

        let video = canonical_detail_url(&format!("https://www.douyin.com/video/{VIDEO_ID}")).expect("video");
        assert!(video.contains("/video/"));
        assert!(!video.contains("/note/"));
    }

    #[test]
    fn rejects_non_detail_pages() {
        for raw in [
            "https://www.douyin.com/".to_string(),
            "https://www.douyin.com/discover".to_string(),
            "https://www.douyin.com/discover/".to_string(),
            "https://www.douyin.com/search/%E7%8C%AB".to_string(),
            "https://www.douyin.com/user/MS4wLjABAAAA".to_string(),
            "https://www.douyin.com/live/7300000000000000009".to_string(),
            "https://www.douyin.com/hot".to_string(),
            "https://www.douyin.com/rank".to_string(),
            "https://www.douyin.com/follow".to_string(),
            "https://www.douyin.com/collection/7300000000000000009".to_string(),
            "https://www.douyin.com/music/7300000000000000009".to_string(),
            "https://www.douyin.com/video/".to_string(),
            "https://www.douyin.com/note/".to_string(),
            "https://www.douyin.com/video/not-a-number".to_string(),
            "https://www.douyin.com/video/123".to_string(),
            format!("https://www.douyin.com/video/{VIDEO_ID}/comment"),
            // 短链必须先跳转，离线规则不猜。
            "https://v.douyin.com/iRAbCdEf/".to_string(),
            // 非抖音域名一律拒绝（含仿冒后缀与子域）。
            format!("https://www.douyin.com.evil.com/video/{VIDEO_ID}"),
            format!("https://evil.com/www.douyin.com/video/{VIDEO_ID}"),
        ] {
            assert_eq!(parse_detail_url(&raw), None, "raw={raw}");
        }
    }

    #[test]
    fn detail_key_roundtrip_and_legacy_bare_id() {
        let note = parse_detail_key(&format!("note:{NOTE_ID}")).expect("note key");
        assert_eq!(note.kind, DouyinDetailKind::Note);
        assert_eq!(
            canonical_url_for_id(&note.key()),
            Some(format!("https://www.douyin.com/note/{NOTE_ID}"))
        );
        // 旧队列/旧接口只给裸数字：按视频处理，行为与改造前一致。
        assert_eq!(
            canonical_url_for_id(VIDEO_ID),
            Some(format!("https://www.douyin.com/video/{VIDEO_ID}"))
        );
        assert_eq!(parse_detail_key("video:abc"), None);
        assert_eq!(parse_detail_key("note:"), None);
        assert_eq!(parse_detail_key("image:7300000000000000001"), None);
    }

    #[test]
    fn ids_match_is_kind_strict_but_bare_id_tolerant() {
        let from_url = detail_id_from_url(&format!("https://www.douyin.com/video/{VIDEO_ID}/?x=1"))
            .expect("id from url");
        assert!(ids_match(&format!("video:{VIDEO_ID}"), &from_url));
        assert!(ids_match(&format!("note:{NOTE_ID}"), NOTE_ID));
        assert!(!ids_match(&format!("note:{NOTE_ID}"), &format!("video:{NOTE_ID}")));
        // B 站/小红书 id 不会被当成抖音作品互通。
        assert!(!ids_match("BV1xx411c7mD", "BV1xx411c7mD"));
        assert!(!ids_match("64f0000000000000000000aa", "64f0000000000000000000aa"));
    }

    #[test]
    fn script_fields_are_fallback_only() {
        // URL 是唯一事实源：脚本 itemId 写错也以 URL 为准。
        let reference = ref_from_parts(
            &format!("https://www.douyin.com/note/{NOTE_ID}"),
            "video",
            VIDEO_ID,
        )
        .expect("reference");
        assert_eq!(reference.kind, DouyinDetailKind::Note);
        assert_eq!(reference.id, NOTE_ID);

        // URL 拿不到时才用脚本字段。
        let fallback = ref_from_parts("", "note", NOTE_ID).expect("fallback");
        assert_eq!(fallback.kind, DouyinDetailKind::Note);
        assert_eq!(fallback.id, NOTE_ID);
        assert_eq!(ref_from_parts("", "", NOTE_ID), None);
        assert_eq!(ref_from_parts("", "note", ""), None);
    }

    #[test]
    fn extract_canonical_url_keeps_note_and_rejects_home() {
        assert_eq!(
            canonical_url(
                &format!("https://www.douyin.com/note/{NOTE_ID}?previous_page=1#top"),
                Platform::Douyin
            ),
            Some(format!("https://www.douyin.com/note/{NOTE_ID}"))
        );
        assert!(is_video_page(
            &format!("https://www.douyin.com/note/{NOTE_ID}"),
            Platform::Douyin
        ));
        assert!(!is_video_page("https://www.douyin.com/", Platform::Douyin));
        assert!(!is_video_page("https://www.douyin.com/discover", Platform::Douyin));
        assert!(!is_video_page("https://www.douyin.com/user/MS4wLjABAAAA", Platform::Douyin));
        assert!(!is_video_page("https://www.douyin.com/live/7300000000000000009", Platform::Douyin));
    }

    #[test]
    fn normalize_value_reads_detail_kind_without_unknown_fields() {
        let value = serde_json::json!({
            "itemId": NOTE_ID,
            "title": "一条图文的标题",
            "author": "作者",
            "url": format!("https://www.douyin.com/note/{NOTE_ID}"),
            "detailKind": "note",
        });
        let (facts, unknown) = normalize_value(&value, Platform::Douyin, 1.0).expect("facts");
        assert_eq!(unknown, 0, "detailKind 必须在字段白名单里");
        assert_eq!(facts.detail_kind, Some(DouyinDetailKind::Note));
        // 小红书语义的 noteType 不能被抖音借用。
        assert_eq!(facts.note_type, None);
        assert!(!facts.filtered);
    }

    #[test]
    fn note_without_duration_survives_pseudo_filter() {
        // 图文页面没有 <video>，时长天然为 0、作者选择器也可能失效；
        // 这类条目不能按 B 站「短时长无作者」规则误删。
        let note_facts = normalize_facts(
            raw_detail("note", NOTE_ID, "图文：周末散步", ""),
            Platform::Douyin,
            1.0,
        )
        .expect("note facts");
        assert!(!note_facts.filtered, "reason={:?}", note_facts.filter_reason);
        assert_eq!(note_facts.detail_kind, Some(DouyinDetailKind::Note));
        let expected_url = format!("https://www.douyin.com/note/{NOTE_ID}");
        assert_eq!(note_facts.canonical_url.as_deref(), Some(expected_url.as_str()));
    }

    #[test]
    fn note_titled_ad_is_not_treated_as_live_ad() {
        let mut raw = raw_detail("note", NOTE_ID, "广告位招租的图文", "作者");
        raw.tags = vec!["广告".to_string()];
        let facts = normalize_facts(raw, Platform::Douyin, 1.0).expect("facts");
        assert!(!facts.filtered, "reason={:?}", facts.filter_reason);
    }

    #[test]
    fn video_and_note_with_same_numeric_id_stay_apart() {
        let video = normalize_facts(
            raw_detail("video", VIDEO_ID, "视频标题", "作者"),
            Platform::Douyin,
            1.0,
        )
        .expect("video facts");
        let note = normalize_facts(
            raw_detail("note", VIDEO_ID, "图文标题", ""),
            Platform::Douyin,
            1.0,
        )
        .expect("note facts");

        assert_ne!(video.item_key, note.item_key, "同号 video/note 不能撞 itemKey");
        assert_eq!(video.detail_kind, Some(DouyinDetailKind::Video));
        assert_eq!(note.detail_kind, Some(DouyinDetailKind::Note));

        let mut items = Vec::new();
        assert_eq!(merge_facts(&mut items, &video, 10), MergeOutcome::New);
        assert_eq!(merge_facts(&mut items, &note, 20), MergeOutcome::New);
        assert_eq!(items.len(), 2);
        let expected_video_url = format!("https://www.douyin.com/video/{VIDEO_ID}");
        let expected_note_url = format!("https://www.douyin.com/note/{VIDEO_ID}");
        assert_eq!(
            items[0].canonical_url.as_deref(),
            Some(expected_video_url.as_str())
        );
        assert_eq!(
            items[1].canonical_url.as_deref(),
            Some(expected_note_url.as_str())
        );
        // 同一条再看一次是更新，不是新条目。
        assert_eq!(merge_facts(&mut items, &note, 30), MergeOutcome::Updated);
        assert_eq!(items.len(), 2);
    }

    #[test]
    fn queue_keeps_note_path_and_dedupes_by_kind() {
        let payload = serde_json::json!({
            "hrefs": [
                format!("/video/{VIDEO_ID}/?previous_page=app_code_link"),
                format!("/note/{NOTE_ID}/"),
                format!("https://www.douyin.com/note/{VIDEO_ID}?x=1"),
                format!("/video/{VIDEO_ID}"),
                "/discover".to_string(),
                "https://v.douyin.com/iRAbCdEf/".to_string(),
            ],
        });
        let candidates = parse_candidates(&payload, Platform::Douyin);
        let ids: Vec<String> = candidates.iter().map(|item| item.id.clone()).collect();
        assert_eq!(
            ids,
            vec![
                format!("video:{VIDEO_ID}"),
                format!("note:{NOTE_ID}"),
                format!("note:{VIDEO_ID}"),
            ]
        );
        assert!(candidates[0].url.contains(&format!("/video/{VIDEO_ID}")));
        assert!(candidates[1].url.contains(&format!("/note/{NOTE_ID}")));
        assert!(candidates[2].url.contains(&format!("/note/{VIDEO_ID}")));
    }

    #[test]
    fn feed_fixture_mixes_video_and_note_and_rejects_non_detail() {
        let payload = serde_json::json!({
            "hrefs": [
                format!("/video/{VIDEO_ID}?from=feed"),
                format!("/note/{NOTE_ID}"),
                format!("/video/{VIDEO_ID}"),
                "/search/猫", "/user/123", "/live/7300000000000000009"
            ],
            "hydration": [{"aweme_id": VIDEO_ID}, {"note_id": NOTE_ID}]
        });
        let urls = extract_feed_urls(&payload);
        assert_eq!(urls.len(), 2);
        assert!(urls[0].contains("/video/") || urls[1].contains("/video/"));
        assert!(urls.iter().any(|url| url.contains("/note/")));
    }

    #[test]
    fn feed_fixture_is_capped_at_fifty() {
        let hrefs: Vec<String> = (0..80)
            .map(|index| format!("/video/{}", 7300000000000000000u64 + index))
            .collect();
        let urls = extract_feed_urls(&serde_json::json!({"hrefs": hrefs}));
        assert_eq!(urls.len(), MAX_FEED_CANDIDATES);
    }

    #[test]
    fn queue_url_match_handles_kind_and_bare_id() {
        assert!(url_matches_video_id(
            &format!("https://www.douyin.com/note/{NOTE_ID}/?previous_page=1"),
            &format!("note:{NOTE_ID}")
        ));
        // 旧接口传裸 id：仍能命中（不区分 kind）。
        assert!(url_matches_video_id(
            &format!("https://www.douyin.com/note/{NOTE_ID}"),
            NOTE_ID
        ));
        // 新队列两类都带 kind：跨形态不命中，避免把视频当成同号图文。
        assert!(!url_matches_video_id(
            &format!("https://www.douyin.com/note/{NOTE_ID}"),
            &format!("video:{NOTE_ID}")
        ));
        assert!(url_matches_video_id(
            &format!("https://www.douyin.com/video/{VIDEO_ID}"),
            &format!("video:{VIDEO_ID}")
        ));
    }

    #[test]
    fn canonical_video_url_keeps_douyin_kind() {
        let expected_note = format!("https://www.douyin.com/note/{NOTE_ID}");
        let expected_video = format!("https://www.douyin.com/video/{VIDEO_ID}");
        assert_eq!(
            canonical_video_url(&format!("note:{NOTE_ID}"), Platform::Douyin).as_deref(),
            Some(expected_note.as_str())
        );
        assert_eq!(
            canonical_video_url(VIDEO_ID, Platform::Douyin).as_deref(),
            Some(expected_video.as_str())
        );
        assert_eq!(
            normalize_video_id(&format!("note:{NOTE_ID}")),
            Some(format!("note:{NOTE_ID}"))
        );
    }

    #[test]
    fn bilibili_and_xiaohongshu_ids_are_untouched() {
        // B 站：BV/av 规则完全不变。
        assert_eq!(
            canonical_video_url("BV1hXWP6dEVL", Platform::Bilibili).as_deref(),
            Some("https://www.bilibili.com/video/BV1hXWP6dEVL")
        );
        assert_eq!(
            canonical_video_url("av170001", Platform::Bilibili).as_deref(),
            Some("https://www.bilibili.com/video/av170001")
        );
        assert!(url_matches_video_id(
            "https://www.bilibili.com/video/BV1hXWP6dEVL/?spm_id_from=333.788",
            "BV1hXWP6dEVL"
        ));
        // 小红书：候选 URL 的 xsec_token 必须保留（裸链接会 403）。
        let payload = serde_json::json!({
            "urls": [
                "https://www.xiaohongshu.com/explore/64f0000000000000000000aa?xsec_token=ABC123&xsec_source=pc_feed"
            ],
        });
        let candidates = parse_candidates(&payload, Platform::Xiaohongshu);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].id, "64f0000000000000000000aa");
        assert!(candidates[0].url.contains("xsec_token=ABC123"));
        // canonical 仍然剥掉 token（导航时才用带 token 的候选 URL）。
        assert_eq!(
            canonical_url(
                "https://www.xiaohongshu.com/explore/64f0000000000000000000aa?xsec_token=ABC123",
                Platform::Xiaohongshu
            )
            .as_deref(),
            Some("https://www.xiaohongshu.com/explore/64f0000000000000000000aa")
        );
        // 抖音规则不会把小红书链接误判成抖音详情。
        assert!(!is_detail_url(
            "https://www.xiaohongshu.com/explore/64f0000000000000000000aa?xsec_token=ABC123"
        ));
    }
}
