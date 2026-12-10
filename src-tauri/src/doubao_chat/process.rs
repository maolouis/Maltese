//! 豆包 CLI 子进程与错误文本工具：杀进程树、错误映射、stderr 清洗。
//!
//! 这些函数不持有会话状态，从 `doubao_chat.rs` 外迁以控制主文件行数。

use std::{
    path::PathBuf,
    process::{Child, Command, Stdio},
};

/// `taskkill /T /F` 才能把 CLI 拉起的子进程（沙箱/工具宿主）一起收掉。
pub(crate) fn kill_child_tree(child: &mut Child, pid: u32) {
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let taskkill = system_root.join("System32").join("taskkill.exe");
    let program = if taskkill.is_file() {
        taskkill
    } else {
        PathBuf::from("taskkill.exe")
    };
    let mut command = Command::new(program);
    command
        .arg("/PID")
        .arg(pid.to_string())
        .arg("/T")
        .arg("/F")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let _ = command.status();
    let _ = child.kill();
    let _ = child.wait();
}

/// 中文错误映射：CLI 的 `errors[]` 本身是中文，但需要补一句「下一步怎么做」。
#[cfg(test)]
pub(crate) fn map_error_message(message: &str, stderr: &str, exit_code: Option<i32>) -> String {
    let trimmed = message.trim();
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.is_empty() || matches!(exit_code, Some(130)) {
        return "已停止生成。".into();
    }
    if lower.contains("未登录")
        || lower.contains("not login")
        || lower.contains("unauthorized")
        || trimmed.contains("请先登录")
    {
        return "豆包 CLI 还没登录：先在终端跑一次 `doubao login`，再回来聊天。".into();
    }
    if lower.contains("invalid_arguments")
        || trimmed.contains("无法识别参数")
        || trimmed.contains("参数非法")
    {
        return format!("豆包 CLI 不接受这次的参数：{trimmed}");
    }
    if lower.contains("数据不存在")
        || lower.contains("会话不存在")
        || lower.contains("session not found")
    {
        return format!("豆包的会话已经不在了（{trimmed}），这次会开一个新会话。");
    }
    if lower.contains("timeout") || trimmed.contains("超时") {
        return format!("豆包这次超时了：{trimmed}");
    }
    // 兜底：CLI 的原文通常已经是中文，直接带出来，避免用户只看到「未知错误」。
    let detail = cli_detail(stderr);
    match detail {
        Some(detail) if !trimmed.contains(&detail) => {
            format!("豆包 CLI 出错：{trimmed}（{detail}）")
        }
        _ => format!("豆包 CLI 出错：{trimmed}"),
    }
}

pub(crate) fn looks_like_missing_session(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    error.contains("数据不存在")
        || error.contains("会话") && error.contains("不存在")
        || lower.contains("not found")
        || lower.contains("session not found")
}

/// stderr 里混着 `[cli-chat] {...}` / ACP 的运行日志，只保留真正像错误/提示的行。
pub(crate) fn cli_detail(stderr: &str) -> Option<String> {
    let mut picked: Vec<String> = Vec::new();
    for line in stderr.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("[cli-chat]") || trimmed.starts_with("[acp]") {
            continue;
        }
        picked.push(trimmed.to_string());
    }
    if picked.is_empty() {
        return None;
    }
    picked.truncate(4);
    Some(picked.join("\n"))
}
