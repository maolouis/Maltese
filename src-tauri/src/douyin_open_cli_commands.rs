// Tauri 命令层：抖音开放 CLI 插件。
//
// 这一层只做参数校验、后台线程调度和账号簿路径拼接；真正的 CLI 调用与
// JSON 解析都在 `douyin_open_cli` / `douyin_open_cli_accounts` 里，便于单测。
// 所有写操作都必须显式 confirmed=true。

use crate::douyin_open_cli::{
    auth_login_begin, auth_login_complete, auth_logout, auth_status, check_update, cli_env,
    comment_reply, comments, locate_cli, profile, run_installer, videos, DouyinAuthStatus,
    DouyinCliEnv, DouyinCommentPage, DouyinError, DouyinInstallResult, DouyinLoginBegin,
    DouyinLoginComplete, DouyinProfile, DouyinUpdateCheck, DouyinVideoList, DouyinWriteResult,
};
use crate::douyin_open_cli_accounts::{
    forget_account, load_account_book, remember_current, DouyinAccountBook, DouyinAccountView,
};
use std::path::PathBuf;

const INSTALL_URL: &str =
    "https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/install.ps1";

fn cli_exe() -> Result<PathBuf, DouyinError> {
    locate_cli().exe.ok_or_else(|| {
        DouyinError::with_detail(
            "CLI_NOT_INSTALLED",
            "还没有安装抖音开放 CLI。点「安装 CLI」即可自动安装。",
            "未找到 %LOCALAPPDATA%\\douyin-open-cli\\bin\\douyin-open-cli.exe",
        )
    })
}

fn accounts_path() -> PathBuf {
    crate::paths::data_root()
        .join("douyin-open-cli")
        .join("accounts.json")
}

async fn in_background<T, F>(job: F) -> Result<T, DouyinError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, DouyinError> + Send + 'static,
{
    match tauri::async_runtime::spawn_blocking(job).await {
        Ok(result) => result,
        Err(error) => Err(DouyinError::new(
            "INTERNAL",
            format!("后台任务没有完成：{error}"),
        )),
    }
}

#[tauri::command]
pub async fn douyin_cli_env() -> Result<DouyinCliEnv, DouyinError> {
    in_background(|| Ok(cli_env())).await
}

#[tauri::command]
pub async fn douyin_cli_install() -> Result<DouyinInstallResult, DouyinError> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|error| {
            DouyinError::new("INSTALL_FAILED", format!("初始化下载器失败：{error}"))
        })?;
    let response = client.get(INSTALL_URL).send().await.map_err(|error| {
        DouyinError::new("INSTALL_FAILED", format!("下载安装脚本失败：{error}"))
    })?;
    if !response.status().is_success() {
        return Err(DouyinError::new(
            "INSTALL_FAILED",
            format!("下载安装脚本失败（HTTP {}）。", response.status()),
        ));
    }
    let script_text = response.text().await.map_err(|error| {
        DouyinError::new("INSTALL_FAILED", format!("读取安装脚本失败：{error}"))
    })?;
    if !script_text.contains("douyin-open-cli") || !script_text.contains("AddToPath") {
        return Err(DouyinError::new(
            "INSTALL_FAILED",
            "下载到的安装脚本内容不符合预期，已停止执行。",
        ));
    }
    in_background(move || {
        let script = std::env::temp_dir().join("douyin-open-cli-install.ps1");
        std::fs::write(&script, script_text).map_err(|error| {
            DouyinError::new("INSTALL_FAILED", format!("保存安装脚本失败：{error}"))
        })?;
        run_installer(&script)
    })
    .await
}

#[tauri::command]
pub async fn douyin_cli_check_update() -> Result<DouyinUpdateCheck, DouyinError> {
    let exe = cli_exe()?;
    in_background(move || check_update(&exe)).await
}

#[tauri::command]
pub async fn douyin_cli_auth_status() -> Result<DouyinAuthStatus, DouyinError> {
    let exe = cli_exe()?;
    in_background(move || auth_status(&exe)).await
}

#[tauri::command]
pub async fn douyin_cli_auth_begin(force: Option<bool>) -> Result<DouyinLoginBegin, DouyinError> {
    let exe = cli_exe()?;
    let force = force.unwrap_or(false);
    in_background(move || auth_login_begin(&exe, force)).await
}

#[tauri::command]
pub async fn douyin_cli_auth_complete() -> Result<DouyinLoginComplete, DouyinError> {
    let exe = cli_exe()?;
    in_background(move || auth_login_complete(&exe)).await
}

#[tauri::command]
pub async fn douyin_cli_auth_logout(confirmed: bool) -> Result<(), DouyinError> {
    if !confirmed {
        return Err(DouyinError::new(
            "CONFIRMATION_REQUIRED",
            "退出登录需要先确认，未执行。",
        ));
    }
    let exe = cli_exe()?;
    in_background(move || auth_logout(&exe)).await
}

#[tauri::command]
pub async fn douyin_cli_profile() -> Result<DouyinProfile, DouyinError> {
    let exe = cli_exe()?;
    in_background(move || profile(&exe)).await
}

#[tauri::command]
pub async fn douyin_cli_videos(count: Option<u32>) -> Result<DouyinVideoList, DouyinError> {
    let exe = cli_exe()?;
    let count = count.unwrap_or(20);
    in_background(move || videos(&exe, count)).await
}

#[tauri::command]
pub async fn douyin_cli_comments(
    video_id: String,
    page_size: Option<u32>,
    page_token: Option<String>,
) -> Result<DouyinCommentPage, DouyinError> {
    if video_id.trim().is_empty() {
        return Err(DouyinError::new("INVALID_ARGUMENT", "缺少作品 ID。"));
    }
    let exe = cli_exe()?;
    let page_size = page_size.unwrap_or(20);
    in_background(move || comments(&exe, video_id.trim(), page_size, page_token.as_deref())).await
}

#[tauri::command]
pub async fn douyin_cli_comment_reply(
    video_id: String,
    comment_id: String,
    text: String,
    confirmed: bool,
) -> Result<DouyinWriteResult, DouyinError> {
    let exe = cli_exe()?;
    in_background(move || comment_reply(&exe, &video_id, &comment_id, &text, confirmed)).await
}

#[tauri::command]
pub async fn douyin_cli_accounts() -> Result<DouyinAccountView, DouyinError> {
    let path = accounts_path();
    in_background(move || {
        let book = load_account_book(&path);
        let mut active_open_id = None;
        if let Some(exe) = locate_cli().exe {
            if let Ok(status) = auth_status(&exe) {
                if status.logged_in {
                    active_open_id = status.open_id;
                }
            }
        }
        Ok(DouyinAccountView {
            accounts: book.accounts,
            active_open_id,
        })
    })
    .await
}

#[tauri::command]
pub async fn douyin_cli_account_remember(
    login_event: Option<bool>,
) -> Result<DouyinAccountBook, DouyinError> {
    let exe = cli_exe()?;
    let path = accounts_path();
    let login_event = login_event.unwrap_or(false);
    in_background(move || {
        let profile = profile(&exe)?;
        remember_current(&path, &profile, login_event)
    })
    .await
}

#[tauri::command]
pub async fn douyin_cli_account_forget(
    open_id: String,
    confirmed: bool,
) -> Result<DouyinAccountBook, DouyinError> {
    if open_id.trim().is_empty() {
        return Err(DouyinError::new("INVALID_ARGUMENT", "缺少账号 open_id。"));
    }
    let path = accounts_path();
    in_background(move || forget_account(&path, open_id.trim(), confirmed)).await
}
