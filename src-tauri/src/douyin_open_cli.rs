// 抖音开放 CLI 接入（T-32）——只读数据面。
//
// 本模块只做三件事：找到 douyin-open-cli、调用它、把它输出的 JSON 整理成面板
// 需要的结构。这里不读写任何 token：登录凭据由 CLI 自己在 Windows 注册表 +
// DPAPI 中保管；账号昵称/头像等公开资料由 `douyin_open_cli_accounts` 单独落盘。
//
// 2.1.1（T-61）起，写路径只允许 `douyin_ops_commands` 的回复提案状态机调用：
// `execute_comment_reply` 是唯一的实发出口（带 --yes），不接受调用方自证的
// `confirmed` 参数；旧命令 `douyin_cli_comment_reply` 已锁定为明确报错。

use crate::douyin_open_cli_process::{
    cli_value_error, find_log_id, parse_cli_json, parse_json_payload, run_cli_json, run_cli_raw,
    tail,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Serialize;
use serde_json::Value;
use std::{
    env, fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(240);
pub(crate) const MAX_DETAIL_CHARS: usize = 600;
const MAX_QR_BYTES: u64 = 4 * 1024 * 1024;

pub fn now_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
#[path = "douyin_open_cli_tests.rs"]
mod tests;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DouyinError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// CLI 原始错误码（映射前，例如 `AUTH_REQUIRED` / `REQUEST_TIMEOUT`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_code: Option<String>,
    /// CLI 返回的错误 LogID（如有），用于排障与审计，不参与重试判断。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub log_id: Option<String>,
}

impl DouyinError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            detail: None,
            raw_code: None,
            log_id: None,
        }
    }

    pub fn with_detail(code: &str, message: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            detail: Some(detail.into()),
            raw_code: None,
            log_id: None,
        }
    }

    pub fn with_raw_code(mut self, raw_code: impl Into<String>) -> Self {
        let raw_code = raw_code.into();
        if !raw_code.trim().is_empty() {
            self.raw_code = Some(raw_code);
        }
        self
    }

    pub fn with_log_id(mut self, log_id: Option<String>) -> Self {
        self.log_id = log_id.filter(|value| !value.trim().is_empty());
        self
    }
}

// ---------------------------------------------------------------------------
// CLI 定位与版本
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct CliLocation {
    pub exe: Option<PathBuf>,
    pub skill_dir: Option<PathBuf>,
    pub install_dir: Option<PathBuf>,
}

impl CliLocation {
    pub fn exe_string(&self) -> Option<String> {
        self.exe
            .as_ref()
            .map(|path| path.to_string_lossy().to_string())
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name).map(PathBuf::from)
}

/// 按官方安装位置、PATH 的顺序找到 CLI。找不到时 exe 为 None。
pub fn locate_cli() -> CliLocation {
    let mut location = CliLocation::default();

    if let Some(local_app_data) = env_path("LOCALAPPDATA") {
        let exe = local_app_data
            .join("douyin-open-cli")
            .join("bin")
            .join("douyin-open-cli.exe");
        if exe.is_file() {
            location.install_dir = exe.parent().and_then(Path::parent).map(Path::to_path_buf);
            location.exe = Some(exe);
        }
    }

    if location.exe.is_none() {
        if let Some(path_var) = env::var_os("PATH") {
            'outer: for directory in env::split_paths(&path_var) {
                for name in ["douyin-open-cli.exe", "douyin-open-cli"] {
                    let candidate = directory.join(name);
                    if candidate.is_file() {
                        location.install_dir = candidate
                            .parent()
                            .and_then(Path::parent)
                            .map(Path::to_path_buf);
                        location.exe = Some(candidate);
                        break 'outer;
                    }
                }
            }
        }
    }

    location.skill_dir = env_path("USERPROFILE")
        .map(|home| home.join(".agents").join("skills").join("douyin-open-cli"))
        .filter(|path| path.is_dir());
    location
}

fn parse_version_output(text: &str) -> Option<String> {
    text.split_whitespace()
        .last()
        .map(|token| token.trim().to_string())
        .filter(|token| {
            token
                .chars()
                .next()
                .map(|ch| ch.is_ascii_digit())
                .unwrap_or(false)
        })
}

pub fn cli_version(exe: &Path) -> Option<String> {
    let output = run_cli_raw(exe, &["--version".to_string()], Duration::from_secs(15)).ok()?;
    parse_version_output(&output.stdout).or_else(|| parse_version_output(&output.stderr))
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinCliEnv {
    pub installed: bool,
    pub exe_path: Option<String>,
    pub version: Option<String>,
    pub skill_dir: Option<String>,
    pub skill_installed: bool,
    pub install_dir: Option<String>,
}

pub fn cli_env() -> DouyinCliEnv {
    let location = locate_cli();
    let version = location.exe.as_deref().and_then(cli_version);
    DouyinCliEnv {
        installed: location.exe.is_some(),
        exe_path: location.exe_string(),
        version,
        skill_installed: location.skill_dir.is_some(),
        skill_dir: location
            .skill_dir
            .as_ref()
            .map(|path| path.to_string_lossy().to_string()),
        install_dir: location
            .install_dir
            .as_ref()
            .map(|path| path.to_string_lossy().to_string()),
    }
}

// ---------------------------------------------------------------------------
// JSON 取值工具
// ---------------------------------------------------------------------------

fn get_ci<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    let object = value.as_object()?;
    if let Some(found) = object.get(key) {
        return Some(found);
    }
    object
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(key))
        .map(|(_, found)| found)
}

fn dig<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for key in path {
        current = get_ci(current, key)?;
    }
    Some(current)
}

fn as_string(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn as_i64(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_u64().map(|item| item as i64))
            .unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse().unwrap_or(0),
        _ => 0,
    }
}

fn as_bool(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_i64().unwrap_or(0) != 0,
        Some(Value::String(text)) => matches!(text.as_str(), "true" | "1" | "yes"),
        _ => false,
    }
}

fn first_url(value: Option<&Value>) -> Option<String> {
    let list = value?;
    let array = list
        .as_array()
        .or_else(|| get_ci(list, "url_list").and_then(Value::as_array))
        .or_else(|| get_ci(list, "UrlList").and_then(Value::as_array))?;
    array.iter().find_map(|item| as_string(Some(item)))
}

fn business_error_from(data: &Value) -> Option<DouyinError> {
    let err_no = as_i64(get_ci(data, "err_no"));
    if err_no == 0 {
        return None;
    }
    let message = as_string(get_ci(data, "err_msg"))
        .unwrap_or_else(|| format!("抖音接口返回错误码 {err_no}"));
    Some(DouyinError::new("CLI_FAILED", message).with_raw_code(format!("ERR_NO_{err_no}")))
}

fn business_error(value: &Value) -> Option<DouyinError> {
    get_ci(value, "data").and_then(business_error_from).map(|error| {
        let log_id = find_log_id(value);
        error.with_log_id(log_id)
    })
}

// ---------------------------------------------------------------------------
// 登录态
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinAuthStatus {
    pub logged_in: bool,
    pub credential_status: String,
    pub open_id: Option<String>,
    pub expires_at: Option<String>,
    pub token_expired: bool,
    pub reauthorization_required: bool,
    pub missing_scopes: Vec<String>,
}

pub fn auth_status(exe: &Path) -> Result<DouyinAuthStatus, DouyinError> {
    let value = run_cli_json(exe, &["auth".into(), "status".into()])?;
    let data = get_ci(&value, "data").cloned().unwrap_or(Value::Null);
    Ok(parse_auth_status(&data))
}

pub fn parse_auth_status(data: &Value) -> DouyinAuthStatus {
    let missing_scopes = get_ci(data, "missing_scopes")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| as_string(Some(item)))
                .collect()
        })
        .unwrap_or_default();
    DouyinAuthStatus {
        logged_in: as_bool(get_ci(data, "logged_in")),
        credential_status: as_string(get_ci(data, "credential_status")).unwrap_or_default(),
        open_id: as_string(get_ci(data, "open_id")),
        expires_at: as_string(get_ci(data, "expires_at")),
        token_expired: as_bool(get_ci(data, "token_expired")),
        reauthorization_required: as_bool(get_ci(data, "reauthorization_required")),
        missing_scopes,
    }
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinLoginBegin {
    pub status: String,
    pub logged_in: bool,
    pub reused: bool,
    pub pending: bool,
    pub qr_image_path: Option<String>,
    pub qr_data_url: Option<String>,
    pub verification_url: Option<String>,
    pub expires_at: Option<String>,
    pub retry_after_seconds: u64,
}

fn qr_data_url(path: &str) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    if metadata.len() > MAX_QR_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    Some(format!("data:image/png;base64,{}", BASE64.encode(bytes)))
}

pub fn auth_login_begin(exe: &Path, force: bool) -> Result<DouyinLoginBegin, DouyinError> {
    let mut args: Vec<String> = vec!["auth".into(), "login".into(), "--begin".into()];
    if force {
        args.push("--force".into());
    }
    let value = run_cli_json(exe, &args)?;
    let data = get_ci(&value, "data").cloned().unwrap_or(Value::Null);
    Ok(parse_login_begin(&data))
}

pub fn parse_login_begin(data: &Value) -> DouyinLoginBegin {
    let status = as_string(get_ci(data, "status")).unwrap_or_default();
    let qr_image_path = as_string(get_ci(data, "qr_image_path"));
    let pending = status.eq_ignore_ascii_case("pending")
        || (!as_bool(get_ci(data, "logged_in")) && qr_image_path.is_some());
    let qr_data_url = qr_image_path.as_deref().and_then(qr_data_url);
    DouyinLoginBegin {
        status: if status.is_empty() {
            if pending {
                "pending".into()
            } else {
                "success".into()
            }
        } else {
            status
        },
        logged_in: as_bool(get_ci(data, "logged_in")),
        reused: as_bool(get_ci(data, "reused")),
        pending,
        qr_image_path,
        qr_data_url,
        verification_url: as_string(get_ci(data, "verification_url")),
        expires_at: as_string(get_ci(data, "expires_at")),
        retry_after_seconds: as_i64(get_ci(data, "retry_after_seconds")).max(0) as u64,
    }
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinLoginComplete {
    pub status: String,
    pub logged_in: bool,
    pub open_id: Option<String>,
    pub retry_after_seconds: u64,
    pub message: Option<String>,
}

pub fn auth_login_complete(exe: &Path) -> Result<DouyinLoginComplete, DouyinError> {
    let value = run_cli_json(exe, &["auth".into(), "login".into(), "--complete".into()])?;
    let data = get_ci(&value, "data").cloned().unwrap_or(Value::Null);
    let status = as_string(get_ci(&data, "status")).unwrap_or_else(|| {
        if as_bool(get_ci(&data, "logged_in")) {
            "success".into()
        } else {
            "pending".into()
        }
    });
    Ok(DouyinLoginComplete {
        logged_in: as_bool(get_ci(&data, "logged_in")) || status.eq_ignore_ascii_case("success"),
        status,
        open_id: as_string(get_ci(&data, "open_id")),
        retry_after_seconds: as_i64(get_ci(&data, "retry_after_seconds")).max(0) as u64,
        message: as_string(get_ci(&data, "message"))
            .or_else(|| as_string(get_ci(&data, "err_msg"))),
    })
}

pub fn auth_logout(exe: &Path) -> Result<(), DouyinError> {
    let value = run_cli_json(exe, &["auth".into(), "logout".into()])?;
    if let Some(error) = business_error(&value) {
        return Err(error);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 账号资料
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinProfile {
    pub open_id: String,
    pub nickname: String,
    pub signature: String,
    pub avatar_url: Option<String>,
    pub unique_id: Option<String>,
    pub short_id: Option<String>,
    pub follower_count: i64,
    pub following_count: i64,
    pub aweme_count: i64,
    pub total_favorited: i64,
}

pub fn profile(exe: &Path) -> Result<DouyinProfile, DouyinError> {
    let value = run_cli_json(exe, &["user".into(), "profile".into()])?;
    if let Some(error) = business_error(&value) {
        return Err(error);
    }
    let api = dig(&value, &["data", "data"])
        .cloned()
        .unwrap_or(Value::Null);
    let info = get_ci(&api, "UserInfo")
        .or_else(|| get_ci(&api, "user_info"))
        .ok_or_else(|| DouyinError::new("CLI_FAILED", "抖音没有返回账号资料，请确认登录状态。"))?;
    Ok(parse_profile(info))
}

pub fn parse_profile(info: &Value) -> DouyinProfile {
    let avatar = get_ci(info, "AvatarLarger")
        .or_else(|| get_ci(info, "AvatarThumb"))
        .or_else(|| get_ci(info, "avatar_larger"))
        .or_else(|| get_ci(info, "avatar_thumb"));
    DouyinProfile {
        open_id: as_string(get_ci(info, "OpenUid").or_else(|| get_ci(info, "OpenId")))
            .unwrap_or_default(),
        nickname: as_string(get_ci(info, "Nickname")).unwrap_or_else(|| "抖音账号".into()),
        signature: as_string(get_ci(info, "Signature")).unwrap_or_default(),
        avatar_url: first_url(avatar),
        unique_id: as_string(get_ci(info, "UniqueId")),
        short_id: as_string(get_ci(info, "ShortId")),
        follower_count: as_i64(get_ci(info, "FollowerCount")),
        following_count: as_i64(get_ci(info, "FollowingCount")),
        aweme_count: as_i64(get_ci(info, "AwemeCount")),
        total_favorited: as_i64(get_ci(info, "TotalFavorited")),
    }
}

// ---------------------------------------------------------------------------
// 作品
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinVideo {
    pub id: String,
    pub title: String,
    pub desc: String,
    pub cover_url: Option<String>,
    pub create_time: i64,
    pub share_url: Option<String>,
    pub digg_count: i64,
    pub comment_count: i64,
    pub share_count: i64,
    pub collect_count: i64,
    pub play_count: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinVideoList {
    pub videos: Vec<DouyinVideo>,
    pub has_more: bool,
    pub cursor: Option<String>,
    pub warning: Option<String>,
}

fn push_id(ids: &mut Vec<String>, id: String) {
    if !id.is_empty() && !ids.contains(&id) {
        ids.push(id);
    }
}

fn collect_video_ids(value: &Value) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    if let Some(items) = dig(value, &["data", "data", "ItemIds"]).and_then(Value::as_array) {
        for item in items {
            if let Some(id) = as_string(Some(item)) {
                push_id(&mut ids, id);
            }
        }
    }
    if let Some(items) = dig(value, &["data", "data", "AwemeList"]).and_then(Value::as_array) {
        for item in items {
            let id = as_string(get_ci(item, "AwemeId"))
                .or_else(|| as_string(get_ci(item, "ItemId")))
                .or_else(|| as_string(get_ci(item, "Id")))
                .or_else(|| {
                    dig(item, &["BaseInfo", "Id"]).and_then(|value| as_string(Some(value)))
                });
            if let Some(id) = id {
                push_id(&mut ids, id);
            }
        }
    }
    ids
}

fn video_id_value(id: &str) -> Option<Value> {
    id.parse::<u64>().ok().map(Value::from)
}

fn parse_video_entry(root: &Value, id: &str) -> Option<DouyinVideo> {
    let info_root = dig(root, &["data", "data", "VideoInfo"])
        .or_else(|| dig(root, &["data", "data", "video_info"]))?;
    let entry = info_root.as_object()?.get(id)?;
    // 真实响应：{ ItemInfo: { BaseInfo, VideoInfo, StatisticsInfo, ShareInfo } }；
    // 部分 PackLevel 或旧版本会把 StatisticsInfo 提到 entry 根部，两种都兼容。
    let item = get_ci(entry, "ItemInfo")
        .or_else(|| get_ci(entry, "item_info"))
        .unwrap_or(entry);
    let base = dig(item, &["BaseInfo"])
        .or_else(|| dig(item, &["base_info"]))
        .unwrap_or(item);
    let desc = as_string(get_ci(base, "Desc")).unwrap_or_default();
    let title = as_string(get_ci(base, "ItemTitle")).unwrap_or_else(|| {
        desc.lines()
            .next()
            .map(|line| line.trim().to_string())
            .filter(|line| !line.is_empty())
            .unwrap_or_else(|| format!("作品 {id}"))
    });
    let cover = dig(item, &["VideoInfo", "Cover"])
        .or_else(|| dig(item, &["video_info", "cover"]))
        .or_else(|| dig(entry, &["VideoInfo", "Cover"]))
        .or_else(|| dig(base, &["Cover"]));
    let empty_stats = Value::Null;
    let stats = get_ci(item, "StatisticsInfo")
        .or_else(|| get_ci(item, "statistics_info"))
        .or_else(|| get_ci(entry, "StatisticsInfo"))
        .unwrap_or(&empty_stats);
    let play_count = get_ci(stats, "PlayCountI64")
        .or_else(|| get_ci(stats, "PlayCount"))
        .map(|value| as_i64(Some(value)));
    Some(DouyinVideo {
        id: as_string(get_ci(base, "Id")).unwrap_or_else(|| id.to_string()),
        title,
        desc,
        cover_url: first_url(cover),
        create_time: as_i64(get_ci(base, "CreateTime")),
        share_url: dig(item, &["ShareInfo", "Url"])
            .or_else(|| dig(item, &["share_info", "url"]))
            .or_else(|| dig(entry, &["ShareInfo", "Url"]))
            .and_then(|value| as_string(Some(value))),
        digg_count: as_i64(get_ci(stats, "DiggCountI64").or_else(|| get_ci(stats, "DiggCount"))),
        comment_count: as_i64(
            get_ci(stats, "CommentCountI64").or_else(|| get_ci(stats, "CommentCount")),
        ),
        share_count: as_i64(get_ci(stats, "ShareCountI64").or_else(|| get_ci(stats, "ShareCount"))),
        collect_count: as_i64(get_ci(stats, "CollectCount")),
        play_count,
    })
}

pub fn videos(exe: &Path, count: u32) -> Result<DouyinVideoList, DouyinError> {
    let count = count.clamp(1, 30);
    let value = run_cli_json(
        exe,
        &[
            "video".into(),
            "list".into(),
            "--count".into(),
            count.to_string(),
        ],
    )?;
    if let Some(error) = business_error(&value) {
        return Err(error);
    }
    let ids = collect_video_ids(&value);
    if ids.is_empty() {
        return Ok(DouyinVideoList::default());
    }
    let mut videos = Vec::new();
    let mut warning = None;
    for chunk in ids.chunks(20) {
        let video_ids: Vec<Value> = chunk.iter().filter_map(|id| video_id_value(id)).collect();
        if video_ids.is_empty() {
            continue;
        }
        let payload = serde_json::json!({ "VideoIds": video_ids, "PackLevel": 3 });
        let request = serde_json::to_string(&payload).unwrap_or_default();
        let detail = run_cli_json(
            exe,
            &["video".into(), "get".into(), "--data".into(), request],
        );
        match detail {
            Ok(detail_value) => {
                if let Some(error) = business_error(&detail_value) {
                    warning = Some(error.message);
                }
                for id in chunk {
                    match parse_video_entry(&detail_value, id) {
                        Some(video) => videos.push(video),
                        None => {
                            warning.get_or_insert_with(|| {
                                "部分作品详情没有返回，只显示作品 ID。".to_string()
                            });
                            videos.push(DouyinVideo {
                                id: id.clone(),
                                title: format!("作品 {id}"),
                                ..DouyinVideo::default()
                            });
                        }
                    }
                }
            }
            Err(error) => {
                warning = Some(error.message);
                for id in chunk {
                    videos.push(DouyinVideo {
                        id: id.clone(),
                        title: format!("作品 {id}"),
                        ..DouyinVideo::default()
                    });
                }
            }
        }
    }
    Ok(DouyinVideoList {
        videos,
        has_more: as_bool(dig(&value, &["data", "data", "HasMore"])),
        cursor: dig(&value, &["data", "data", "Cursor"]).and_then(|value| as_string(Some(value))),
        warning,
    })
}

// ---------------------------------------------------------------------------
// 评论
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DouyinReplyComment {
    pub cid: String,
    pub text: String,
    pub create_time: i64,
    pub nickname: String,
    pub user_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinComment {
    pub cid: String,
    pub text: String,
    pub create_time: i64,
    pub digg_count: i64,
    pub nickname: String,
    pub avatar_url: Option<String>,
    pub reply_id: Option<String>,
    pub reply_count: i64,
    pub reply_comments: Vec<DouyinReplyComment>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinCommentPage {
    pub total: i64,
    pub has_more: bool,
    pub cursor: Option<String>,
    pub comments: Vec<DouyinComment>,
}

fn comment_container(value: &Value) -> Option<&Value> {
    if let Some(responses) = dig(value, &["data", "http_responses"]).and_then(Value::as_array) {
        for response in responses.iter().rev() {
            if let Some(body) = dig(response, &["body", "data"]) {
                if get_ci(body, "comments").is_some() {
                    return Some(body);
                }
            }
        }
    }
    dig(value, &["data", "data"])
        .filter(|value| get_ci(value, "comments").is_some())
        .or_else(|| dig(value, &["data"]).filter(|value| get_ci(value, "comments").is_some()))
}

pub fn comments(
    exe: &Path,
    video_id: &str,
    page_size: u32,
    page_token: Option<&str>,
) -> Result<DouyinCommentPage, DouyinError> {
    let mut args: Vec<String> = vec![
        "comment".into(),
        "list".into(),
        "--video-id".into(),
        video_id.to_string(),
        "--page-size".into(),
        page_size.clamp(1, 50).to_string(),
    ];
    if let Some(token) = page_token.filter(|token| !token.trim().is_empty()) {
        args.push("--page-token".into());
        args.push(token.trim().to_string());
    }
    let value = run_cli_json(exe, &args)?;
    if let Some(error) = business_error(&value) {
        return Err(error);
    }
    let container = comment_container(&value)
        .ok_or_else(|| DouyinError::new("CLI_FAILED", "抖音没有返回评论数据，请稍后重试。"))?;
    if let Some(error) = business_error_from(container) {
        return Err(error);
    }
    Ok(parse_comment_page(container))
}

fn parse_reply_comment(item: &Value) -> DouyinReplyComment {
    let user = get_ci(item, "user");
    DouyinReplyComment {
        cid: as_string(get_ci(item, "cid").or_else(|| get_ci(item, "comment_id")))
            .unwrap_or_default(),
        text: as_string(get_ci(item, "text")).unwrap_or_default(),
        create_time: as_i64(get_ci(item, "create_time")),
        nickname: user
            .and_then(|value| as_string(get_ci(value, "nickname")))
            .or_else(|| as_string(get_ci(item, "nickname")))
            .unwrap_or_else(|| "抖音用户".into()),
        user_id: user.and_then(|value| {
            as_string(get_ci(value, "uid").or_else(|| get_ci(value, "sec_uid")))
        }),
    }
}

pub fn parse_comment_page(container: &Value) -> DouyinCommentPage {
    let items = get_ci(container, "comments")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut comments = Vec::new();
    for item in &items {
        let user = get_ci(item, "user");
        let reply_comments: Vec<DouyinReplyComment> = get_ci(item, "reply_comment")
            .and_then(Value::as_array)
            .map(|items| items.iter().map(parse_reply_comment).collect())
            .unwrap_or_default();
        let reply_count = if reply_comments.is_empty() {
            as_i64(get_ci(item, "reply_count")).max(0)
        } else {
            reply_comments.len() as i64
        };
        comments.push(DouyinComment {
            cid: as_string(get_ci(item, "cid").or_else(|| get_ci(item, "comment_id")))
                .unwrap_or_default(),
            text: as_string(get_ci(item, "text")).unwrap_or_default(),
            create_time: as_i64(get_ci(item, "create_time")),
            digg_count: as_i64(get_ci(item, "digg_count")),
            nickname: user
                .and_then(|value| as_string(get_ci(value, "nickname")))
                .unwrap_or_else(|| "抖音用户".into()),
            avatar_url: user.and_then(|value| {
                first_url(
                    get_ci(value, "avatar_thumb").or_else(|| get_ci(value, "avatar_thumbnail")),
                )
            }),
            reply_id: as_string(get_ci(item, "reply_id")).filter(|id| id != "0"),
            reply_count,
            reply_comments,
        });
    }
    DouyinCommentPage {
        total: as_i64(get_ci(container, "total")),
        has_more: as_bool(get_ci(container, "has_more")),
        cursor: get_ci(container, "cursor").and_then(|value| as_string(Some(value))),
        comments,
    }
}

// ---------------------------------------------------------------------------
// 评论命令能力探测（本地 help，不访问网络）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DouyinCommentCapability {
    pub comment_list: bool,
    pub comment_reply: bool,
}

fn help_probe_supported(stdout: &str, stderr: &str, code: Option<i32>) -> bool {
    let combined = format!("{stdout}\n{stderr}").to_lowercase();
    if combined.contains("unknown command") || combined.contains("unknown subcommand") {
        return false;
    }
    if let Some(value) = parse_json_payload(stdout) {
        match value.get("ok").and_then(Value::as_bool) {
            Some(false) => return false,
            Some(true) => return true,
            None => {}
        }
        if get_ci(&value, "error").is_some() {
            return false;
        }
        if get_ci(&value, "data").is_some() {
            return true;
        }
    }
    if code == Some(0) {
        return true;
    }
    combined.contains("usage")
        || combined.contains("--video-id")
        || combined.contains("--comment-id")
        || combined.contains("--page-size")
}

fn probe_comment_subcommand(exe: &Path, args: &[&str]) -> bool {
    let args: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
    match run_cli_raw(exe, &args, Duration::from_secs(15)) {
        Ok(output) => help_probe_supported(&output.stdout, &output.stderr, output.code),
        Err(_) => false,
    }
}

/// 探测当前 CLI 是否提供 `comment list` / `comment reply`。
/// 1.0.12 会返回 `INVALID_ARGUMENT: unknown command "comment"`，兼容版本会返回 help。
pub fn probe_comment_capability(exe: &Path) -> DouyinCommentCapability {
    DouyinCommentCapability {
        comment_list: probe_comment_subcommand(exe, &["comment", "list", "--help"]),
        comment_reply: probe_comment_subcommand(exe, &["comment", "reply", "--help"]),
    }
}

// ---------------------------------------------------------------------------
// 评论回复（唯一实发出口）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DouyinWriteResult {
    pub submitted: bool,
    pub message: String,
    pub log_id: Option<String>,
    pub receipt_comment_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommentReplyFailureKind {
    /// CLI 明确返回了业务错误（ok:false / 抖音 err_no），可以确定没有发送成功。
    Definite,
    /// 超时、启动失败或响应不可解析：无法确认请求是否已经发出，从严按未知处理。
    Uncertain,
}

#[derive(Debug, Clone)]
pub struct CommentReplyFailure {
    pub kind: CommentReplyFailureKind,
    pub error: DouyinError,
}

impl CommentReplyFailure {
    fn definite(error: DouyinError) -> Self {
        Self {
            kind: CommentReplyFailureKind::Definite,
            error,
        }
    }

    fn uncertain(error: DouyinError) -> Self {
        Self {
            kind: CommentReplyFailureKind::Uncertain,
            error,
        }
    }
}

pub fn validate_reply_text(text: &str) -> Result<String, DouyinError> {
    let text = text.trim();
    if text.is_empty() {
        return Err(DouyinError::new("INVALID_ARGUMENT", "回复内容不能为空。"));
    }
    if text.chars().count() > 500 {
        return Err(DouyinError::new(
            "INVALID_ARGUMENT",
            "回复内容超过 500 字，请精简后再发送。",
        ));
    }
    Ok(text.to_string())
}

/// 只从兼容 CLI 的回复响应里找明确表示「新回复 ID」的字段；不猜 `reply_id`
/// （它可能是父评论），也不臆造不存在于 CLI 输出里的字段。
fn extract_receipt_comment_id(value: &Value) -> Option<String> {
    const RECEIPT_KEYS: [&str; 5] = [
        "reply_comment_id",
        "reply_cid",
        "new_comment_id",
        "cid",
        "comment_id",
    ];
    fn from_object(object: &Value) -> Option<String> {
        for key in RECEIPT_KEYS {
            if let Some(found) = as_string(get_ci(object, key)).filter(|id| id != "0") {
                return Some(found);
            }
        }
        if let Some(reply) = get_ci(object, "reply_comment") {
            for key in RECEIPT_KEYS {
                if let Some(found) = as_string(get_ci(reply, key)).filter(|id| id != "0") {
                    return Some(found);
                }
            }
        }
        None
    }
    let data = get_ci(value, "data")?;
    from_object(data).or_else(|| get_ci(data, "data").and_then(from_object))
}

/// 写路径错误分类：只有明确的业务拒绝（未登录/无权限/限频/参数非法/风控等）
/// 才算 `Definite`（可确定未发送）；超时、取消、网络错误、CLI 超时、
/// `WRITE_OUTCOME_UNKNOWN` 以及任何未列举的新错误码都按 `Uncertain` 处理，
/// 进入 `submit_unknown`，避免「未发送成功请重试」诱发重复发送。
pub(crate) fn is_uncertain_write_error_code(raw_code: &str) -> bool {
    !matches!(
        raw_code.trim().to_ascii_uppercase().as_str(),
        "AUTH_REQUIRED"
            | "AUTH_PENDING"
            | "LOGIN_PENDING"
            | "AUTH_REFRESH_FAILED"
            | "INVALID_ARGUMENT"
            | "NOT_LOGGED_IN"
            | "PERMISSION_DENIED"
            | "FORBIDDEN"
            | "SCOPE_MISSING"
            | "RATE_LIMITED"
            | "TOO_MANY_REQUESTS"
            | "RISK_CONTROL"
            | "CONTENT_REJECTED"
            | "CONTENT_BLOCKED"
            | "PARAM_INVALID"
            | "NOT_FOUND"
            | "COMMENT_NOT_FOUND"
            | "VIDEO_NOT_FOUND"
            | "ACCOUNT_MISMATCH"
    )
}

/// 解释唯一写命令 `comment reply` 的结构化响应；单测直接喂 JSON 覆盖错误分类。
pub(crate) fn interpret_comment_reply_value(
    value: &Value,
) -> Result<DouyinWriteResult, CommentReplyFailure> {
    if let Some(error) = cli_value_error(value) {
        let raw_code = error.raw_code.clone().unwrap_or_else(|| error.code.clone());
        if is_uncertain_write_error_code(&raw_code) {
            let uncertain = DouyinError::new(
                "WRITE_OUTCOME_UNKNOWN",
                "提交结果未知（超时或响应异常）；请先到抖音确认，不要重复发送。",
            )
            .with_raw_code(raw_code)
            .with_log_id(error.log_id.clone());
            return Err(CommentReplyFailure::uncertain(uncertain));
        }
        return Err(CommentReplyFailure::definite(error));
    }
    if let Some(error) = business_error(value) {
        return Err(CommentReplyFailure::definite(error));
    }
    if !value.is_object() {
        return Err(CommentReplyFailure::uncertain(DouyinError::new(
            "CLI_FAILED",
            "抖音 CLI 返回了无法识别的回复结果。",
        )));
    }
    let ok_flag = value.get("ok").and_then(Value::as_bool);
    if ok_flag != Some(true) && get_ci(value, "data").is_none() {
        return Err(CommentReplyFailure::uncertain(DouyinError::new(
            "CLI_FAILED",
            "抖音 CLI 返回的回复结果缺少成功标记，无法确认是否已发送。",
        )));
    }
    let log_id = as_string(dig(value, &["data", "log_id"]))
        .or_else(|| as_string(dig(value, &["data", "data", "log_id"])))
        .or_else(|| find_log_id(value));
    Ok(DouyinWriteResult {
        submitted: true,
        message: "回复已提交。".to_string(),
        log_id,
        receipt_comment_id: extract_receipt_comment_id(value),
    })
}

/// 唯一的评论回复实发函数：参数合法性由调用方在状态机里再次校验；这里不发
/// `--yes` 之外的任何交互，也不接受调用方传入的 confirmed 标志。
pub fn execute_comment_reply(
    exe: &Path,
    video_id: &str,
    comment_id: &str,
    text: &str,
) -> Result<DouyinWriteResult, CommentReplyFailure> {
    let text = validate_reply_text(text).map_err(CommentReplyFailure::definite)?;
    if video_id.trim().is_empty() || comment_id.trim().is_empty() {
        return Err(CommentReplyFailure::definite(DouyinError::new(
            "INVALID_ARGUMENT",
            "缺少要回复的作品或评论 ID。",
        )));
    }
    let args: Vec<String> = vec![
        "comment".into(),
        "reply".into(),
        "--video-id".into(),
        video_id.trim().to_string(),
        "--comment-id".into(),
        comment_id.trim().to_string(),
        "--text".into(),
        text,
        "--yes".into(),
    ];
    let output = run_cli_raw(exe, &args, Duration::from_secs(90))
        .map_err(CommentReplyFailure::uncertain)?;
    let Some(value) = parse_json_payload(&output.stdout) else {
        let error = parse_cli_json(&output).err().unwrap_or_else(|| {
            DouyinError::new("CLI_FAILED", "抖音 CLI 没有返回可解析的回复结果。")
        });
        return Err(CommentReplyFailure::uncertain(error));
    };
    interpret_comment_reply_value(&value)
}

// ---------------------------------------------------------------------------
// 版本检查与安装
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinUpdateCheck {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
}

pub fn check_update(exe: &Path) -> Result<DouyinUpdateCheck, DouyinError> {
    let value = run_cli_json(exe, &["self".into(), "update".into(), "--check".into()])?;
    let data = get_ci(&value, "data").cloned().unwrap_or(Value::Null);
    Ok(DouyinUpdateCheck {
        current_version: as_string(get_ci(&data, "current_version")).unwrap_or_default(),
        latest_version: as_string(get_ci(&data, "latest_version")).unwrap_or_default(),
        update_available: as_bool(get_ci(&data, "update_available")),
    })
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinInstallResult {
    pub installed: bool,
    pub exe_path: Option<String>,
    pub version: Option<String>,
    pub log_tail: String,
}

/// 运行已经下载到本地的官方 install.ps1。
pub fn run_installer(script: &Path) -> Result<DouyinInstallResult, DouyinError> {
    let args: Vec<String> = vec![
        "-NoProfile".into(),
        "-ExecutionPolicy".into(),
        "Bypass".into(),
        "-File".into(),
        script.to_string_lossy().to_string(),
        "-Force".into(),
        "-AddToPath".into(),
    ];
    let output =
        run_cli_raw(Path::new("powershell.exe"), &args, INSTALL_TIMEOUT).map_err(|error| {
            if error.code == "CLI_TIMEOUT" {
                DouyinError::new(
                    "INSTALL_FAILED",
                    "安装脚本在 240 秒内没有完成，请检查网络后重试。",
                )
            } else {
                error
            }
        })?;
    let log = format!("{}\n{}", output.stdout.trim(), output.stderr.trim());
    if output.code != Some(0) {
        return Err(DouyinError::with_detail(
            "INSTALL_FAILED",
            "安装脚本没有成功完成，请检查网络后重试。",
            tail(&log, 900),
        ));
    }
    let location = locate_cli();
    let version = location.exe.as_deref().and_then(cli_version);
    Ok(DouyinInstallResult {
        installed: location.exe.is_some(),
        exe_path: location.exe_string(),
        version,
        log_tail: tail(&log, 900),
    })
}
