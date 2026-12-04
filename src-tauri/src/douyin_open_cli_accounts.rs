// 抖音账号簿（T-32 多账号）。
//
// 只保存公开资料：open_id、昵称、头像 URL、抖音号、最近登录/拉取时间。
// 绝不保存 access token、refresh token、私钥或任何凭据字段；读到旧文件里
// 多余的字段时，下一次保存会把它们丢掉（见单测）。
//
// 切换账号的做法：CLI 单实例只有一份登录态，切换 = 退出当前登录 → 重新扫码。
// 这样凭据始终由 CLI 在 Windows 注册表 + DPAPI 中保管，不落明文。

use crate::douyin_open_cli::{now_seconds, DouyinError, DouyinProfile};
use serde::{Deserialize, Serialize};
use std::{fs, path::Path};

const ACCOUNT_BOOK_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DouyinAccountRecord {
    pub open_id: String,
    pub nickname: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub unique_id: Option<String>,
    #[serde(default)]
    pub short_id: Option<String>,
    /// 最近一次确认登录的时间，Unix 秒。
    #[serde(default)]
    pub last_login_at: i64,
    /// 最近一次成功拉取资料的时间，Unix 秒。
    #[serde(default)]
    pub last_seen_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinAccountBook {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub accounts: Vec<DouyinAccountRecord>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DouyinAccountView {
    pub accounts: Vec<DouyinAccountRecord>,
    pub active_open_id: Option<String>,
}

pub fn load_account_book(path: &Path) -> DouyinAccountBook {
    let Ok(text) = fs::read_to_string(path) else {
        return DouyinAccountBook {
            version: ACCOUNT_BOOK_VERSION,
            accounts: Vec::new(),
        };
    };
    let mut book: DouyinAccountBook = serde_json::from_str(&text).unwrap_or_default();
    if book.version == 0 {
        book.version = ACCOUNT_BOOK_VERSION;
    }
    book
}

fn save_account_book(path: &Path, book: &DouyinAccountBook) -> Result<(), DouyinError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| DouyinError::new("IO_ERROR", format!("无法创建账号目录：{error}")))?;
    }
    // 逐字段重建，确保未来/旧文件里的未知字段（尤其是 token）不会被写回。
    let mut sanitized = DouyinAccountBook {
        version: ACCOUNT_BOOK_VERSION,
        accounts: Vec::new(),
    };
    for record in &book.accounts {
        if record.open_id.trim().is_empty() {
            continue;
        }
        sanitized.accounts.push(DouyinAccountRecord {
            open_id: record.open_id.trim().to_string(),
            nickname: record.nickname.trim().to_string(),
            avatar_url: record.avatar_url.clone(),
            unique_id: record.unique_id.clone(),
            short_id: record.short_id.clone(),
            last_login_at: record.last_login_at,
            last_seen_at: record.last_seen_at,
        });
    }
    let bytes = serde_json::to_vec_pretty(&sanitized)
        .map_err(|error| DouyinError::new("IO_ERROR", format!("无法序列化账号簿：{error}")))?;
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, bytes)
        .map_err(|error| DouyinError::new("IO_ERROR", format!("无法写入账号簿：{error}")))?;
    fs::rename(&temp, path)
        .map_err(|error| DouyinError::new("IO_ERROR", format!("无法保存账号簿：{error}")))?;
    Ok(())
}

/// 登录成功或刷新资料时写入账号簿。`login_event` 为 true 时更新最近登录时间。
pub fn upsert_account(
    path: &Path,
    profile: &DouyinProfile,
    now: i64,
    login_event: bool,
) -> Result<DouyinAccountBook, DouyinError> {
    if profile.open_id.trim().is_empty() {
        return Err(DouyinError::new(
            "INVALID_ARGUMENT",
            "账号资料缺少 open_id，无法记录。",
        ));
    }
    let mut book = load_account_book(path);
    let mut found = false;
    for record in book.accounts.iter_mut() {
        if record.open_id == profile.open_id {
            record.nickname = profile.nickname.clone();
            record.avatar_url = profile.avatar_url.clone();
            record.unique_id = profile.unique_id.clone();
            record.short_id = profile.short_id.clone();
            record.last_seen_at = now;
            if login_event || record.last_login_at == 0 {
                record.last_login_at = now;
            }
            found = true;
        }
    }
    if !found {
        book.accounts.push(DouyinAccountRecord {
            open_id: profile.open_id.clone(),
            nickname: profile.nickname.clone(),
            avatar_url: profile.avatar_url.clone(),
            unique_id: profile.unique_id.clone(),
            short_id: profile.short_id.clone(),
            last_login_at: now,
            last_seen_at: now,
        });
    }
    book.accounts.sort_by(|left, right| {
        right
            .last_seen_at
            .cmp(&left.last_seen_at)
            .then_with(|| left.nickname.cmp(&right.nickname))
    });
    save_account_book(path, &book)?;
    Ok(book)
}

pub fn forget_account(
    path: &Path,
    open_id: &str,
    confirmed: bool,
) -> Result<DouyinAccountBook, DouyinError> {
    if !confirmed {
        return Err(DouyinError::new(
            "CONFIRMATION_REQUIRED",
            "还没有确认要移除这个账号记录。",
        ));
    }
    let mut book = load_account_book(path);
    book.accounts.retain(|record| record.open_id != open_id);
    save_account_book(path, &book)?;
    Ok(book)
}

pub fn remember_current(
    path: &Path,
    profile: &DouyinProfile,
    login_event: bool,
) -> Result<DouyinAccountBook, DouyinError> {
    upsert_account(path, profile, now_seconds(), login_event)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> std::path::PathBuf {
        std::env::temp_dir()
            .join(format!("douyin-accounts-{name}-{}", now_seconds()))
            .join("accounts.json")
    }

    #[test]
    fn roundtrip_strips_token_fields() {
        let path = temp_path("strip");
        fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        let legacy = serde_json::json!({
            "version": 1,
            "accounts": [{
                "openId": "_000A",
                "nickname": "A",
                "accessToken": "should-not-be-kept",
                "refreshToken": "secret"
            }]
        });
        fs::write(&path, serde_json::to_vec(&legacy).unwrap()).expect("write");
        let book = load_account_book(&path);
        assert_eq!(book.accounts.len(), 1);
        let profile = DouyinProfile {
            open_id: "_000A".into(),
            nickname: "A2".into(),
            ..DouyinProfile::default()
        };
        upsert_account(&path, &profile, 100, true).expect("upsert");
        let text = fs::read_to_string(&path).expect("read");
        assert!(!text.contains("accessToken"));
        assert!(!text.contains("refreshToken"));
        assert!(!text.contains("should-not-be-kept"));
        assert!(text.contains("A2"));
        let _ = fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn corrupt_file_is_treated_as_empty() {
        let path = temp_path("corrupt");
        fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        fs::write(&path, b"not json").expect("write");
        let book = load_account_book(&path);
        assert!(book.accounts.is_empty());
        let _ = fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn forget_requires_confirmation() {
        let path = temp_path("forget");
        fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        let error = forget_account(&path, "_000A", false).expect_err("error");
        assert_eq!(error.code, "CONFIRMATION_REQUIRED");
        let _ = fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn login_event_updates_last_login_only_when_asked() {
        let path = temp_path("login-event");
        fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        let profile = DouyinProfile {
            open_id: "_000B".into(),
            nickname: "B".into(),
            ..DouyinProfile::default()
        };
        let first = upsert_account(&path, &profile, 100, true).expect("first");
        assert_eq!(first.accounts[0].last_login_at, 100);
        let second = upsert_account(&path, &profile, 200, false).expect("second");
        assert_eq!(second.accounts[0].last_login_at, 100);
        assert_eq!(second.accounts[0].last_seen_at, 200);
        let _ = fs::remove_dir_all(path.parent().expect("parent"));
    }
}
