// Tauri 命令层：抖音开放 CLI 插件。
//
// 这一层只做参数校验、后台线程调度和账号簿路径拼接；真正的 CLI 调用与
// JSON 解析都在 `douyin_open_cli` / `douyin_open_cli_accounts` 里，便于单测。
// T-61 起旧的 `douyin_cli_comment_reply`（调用方自证 confirmed）已锁定为报错；
// 唯一写路径是 `douyin_ops_commands` 的回复提案确认状态机。

use crate::douyin_open_cli::{
    auth_login_begin, auth_login_complete, auth_logout, auth_status, check_update, cli_env,
    comments, locate_cli, profile, run_installer, videos, DouyinAuthStatus, DouyinCliEnv,
    DouyinCommentPage, DouyinError, DouyinInstallResult, DouyinLoginBegin, DouyinLoginComplete,
    DouyinProfile, DouyinUpdateCheck, DouyinVideoList, DouyinWriteResult,
};
use crate::douyin_open_cli_accounts::{
    forget_account, load_account_book, remember_current, DouyinAccountBook, DouyinAccountView,
};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

const INSTALL_URL: &str =
    "https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/install.ps1";

/// 允许下载安装脚本的来源主机（抖音官方 CDN）。重定向到其他主机一律拒绝。
const INSTALL_ALLOWED_HOSTS: &[&str] = &["lf-aihub.douyinpic.com"];

/// 官方 install.ps1 的 SHA-256 白名单（小写十六进制）。
/// 官方脚本更新时，在这里追加新值并随版本发布；不在此列表里的一律拒绝执行。
const INSTALL_SCRIPT_SHA256_ALLOWLIST: &[&str] = &[
    "9aaf1d088e26bc2d509abb5dd8c8e07f3c8ae0f29698ca5175b6e91041b15cb2",
];

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn ensure_install_source(url: &reqwest::Url) -> Result<(), DouyinError> {
    let host = url.host_str().unwrap_or_default();
    let allowed = url.scheme() == "https"
        && INSTALL_ALLOWED_HOSTS
            .iter()
            .any(|candidate| candidate.eq_ignore_ascii_case(host));
    if allowed {
        return Ok(());
    }
    Err(DouyinError::with_detail(
        "INSTALL_SOURCE_REJECTED",
        "安装脚本的来源不在允许列表里，已拒绝执行。请改用「查看安装指南」手动安装。",
        format!("来源：{url}"),
    ))
}

fn verify_install_script(
    bytes: &[u8],
    allowlist: &[&str],
) -> Result<(), DouyinError> {
    let actual = sha256_hex(bytes);
    if allowlist
        .iter()
        .any(|expected| expected.eq_ignore_ascii_case(&actual))
    {
        return Ok(());
    }
    Err(DouyinError::with_detail(
        "INSTALL_HASH_MISMATCH",
        "下载到的安装脚本校验不通过，已拒绝执行。请更新 Maltese 后重试，或打开「查看安装指南」手动安装。",
        format!(
            "期望 SHA-256：{}\n实际 SHA-256：{actual}",
            allowlist.join(" 或 ")
        ),
    ))
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn verify_install_script_accepts_allowlisted_hash_case_insensitively() {
        let hash = sha256_hex(b"abc").to_uppercase();
        verify_install_script(b"abc", &[hash.as_str()]).expect("allowlisted hash must pass");
    }

    #[test]
    fn verify_install_script_rejects_unknown_hash_with_actionable_detail() {
        let error =
            verify_install_script(b"abc", &["deadbeef"]).expect_err("unknown hash must fail");
        assert_eq!(error.code, "INSTALL_HASH_MISMATCH");
        let detail = error.detail.unwrap_or_default();
        assert!(detail.contains("期望 SHA-256"), "detail={detail}");
        assert!(detail.contains("实际 SHA-256"), "detail={detail}");
        assert!(detail.contains(&sha256_hex(b"abc")), "detail={detail}");
        assert!(error.message.contains("拒绝执行"));
    }

    #[test]
    fn install_source_accepts_official_https_host() {
        let url = reqwest::Url::parse(INSTALL_URL).expect("install url");
        ensure_install_source(&url).expect("official https host must pass");
    }

    #[test]
    fn install_source_rejects_other_host_and_plain_http() {
        for raw in [
            "https://evil.example/install.ps1",
            "http://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/install.ps1",
        ] {
            let url = reqwest::Url::parse(raw).expect("url");
            let error = ensure_install_source(&url).expect_err("source must be rejected");
            assert_eq!(error.code, "INSTALL_SOURCE_REJECTED");
        }
    }

    #[test]
    fn pinned_hash_is_lowercase_sha256() {
        for hash in INSTALL_SCRIPT_SHA256_ALLOWLIST {
            assert_eq!(hash.len(), 64, "hash={hash}");
            assert!(
                hash.chars()
                    .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase()),
                "hash={hash}"
            );
        }
    }
}

#[tauri::command]
pub async fn douyin_cli_env() -> Result<DouyinCliEnv, DouyinError> {
    in_background(|| Ok(cli_env())).await
}

#[tauri::command]
pub async fn douyin_cli_install(confirmed: bool) -> Result<DouyinInstallResult, DouyinError> {
    if !confirmed {
        return Err(DouyinError::with_detail(
            "CONFIRMATION_REQUIRED",
            "安装远程脚本前需要先确认安装来源，本次未执行。",
            format!("下载地址：{INSTALL_URL}\n校验方式：SHA-256 固定哈希"),
        ));
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let host = attempt.url().host_str().unwrap_or_default();
            if INSTALL_ALLOWED_HOSTS
                .iter()
                .any(|candidate| candidate.eq_ignore_ascii_case(host))
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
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
    ensure_install_source(response.url())?;
    let script_bytes = response.bytes().await.map_err(|error| {
        DouyinError::new("INSTALL_FAILED", format!("读取安装脚本失败：{error}"))
    })?;
    verify_install_script(&script_bytes, INSTALL_SCRIPT_SHA256_ALLOWLIST)?;
    let script_text = String::from_utf8_lossy(&script_bytes);
    if !script_text.contains("douyin-open-cli") || !script_text.contains("AddToPath") {
        return Err(DouyinError::new(
            "INSTALL_FAILED",
            "下载到的安装脚本内容不符合预期，已停止执行。",
        ));
    }
    in_background(move || {
        let script = std::env::temp_dir().join("douyin-open-cli-install.ps1");
        std::fs::write(&script, script_bytes).map_err(|error| {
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

/// 旧入口（T-32/T-37）只靠调用方传入 `confirmed=true` 就实发评论回复，没有
/// 目标快照、账号绑定、单次消费与真实确认回读。T-61 起锁定为明确报错：
/// 无论 confirmed 传什么都不会访问 CLI，更不会发送任何内容。
#[tauri::command]
pub async fn douyin_cli_comment_reply(
    window: tauri::WebviewWindow,
    video_id: String,
    comment_id: String,
    text: String,
    confirmed: bool,
) -> Result<DouyinWriteResult, DouyinError> {
    let _ = (window.label(), video_id, comment_id, text, confirmed);
    Err(DouyinError::with_detail(
        "LEGACY_WRITE_DISABLED",
        "旧的评论回复入口已禁用：不再接受调用方自证的 confirmed 参数，未发送任何内容。请在「抖音运营」的回复提案里核对并确认，由后端状态机提交（需要支持 comment 命令并能回读的兼容 CLI）。",
        "T-61：唯一写路径为 douyin_ops_confirm_proposal → douyin_ops_submit_proposal。",
    ))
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
