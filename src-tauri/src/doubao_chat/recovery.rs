//! `session/load` 失效自愈 + 聊天工作目录规范化。
//!
//! 纯逻辑、不碰 Tauri：抽成独立文件，避免主文件继续膨胀（架构门禁限制
//! `doubao_chat.rs` 行数）。2.0.11 / P0-2 的三条规则都在这里：
//! 1. `-32602 Invalid params`（会话属于别的工作目录等）只在 `session/load` 阶段自愈；
//! 2. 权限模式类 `-32602` 继续交给 `mode_unavailable` 走单次重启，不被吞掉；
//! 3. 交给 CLI 的 cwd 统一盘符/目录大小写，避免同一目录两种写法导致会话对不上。

use std::path::{Path, PathBuf};

use crate::doubao_acp::{mode_unavailable, AcpErrorInfo};

use super::looks_like_missing_session;

/// `session/load` 的旧会话句柄失效（CLI 认为它属于别的工作目录 / 已被清理）时，
/// 本轮自动换新会话的提示：非阻断，但要让主人知道上下文重新开始了。
pub const STALE_SESSION_RESET_NOTICE: &str =
    "上一轮的豆包会话已经失效（CLI 认为它属于别的工作目录或已被清理），本轮已自动新建会话，上下文从这一轮重新开始。";

/// `session/load` 阶段专属的可恢复失败。
///
/// 命中两类都直接丢弃失效 `sessionId` 改开新会话：
/// 1. 会话已不存在（清理/换机/CLI 不跨进程持久化）——沿用旧的 `looks_like_missing_session`；
/// 2. ACP `-32602 Invalid params` 且**不是**权限模式问题（2.38.4 典型文案：
///    `Invalid params: The requested session belongs to a different working directory`）。
///
/// 只给 `session/load` 用：`session/new` 与 `session/prompt` 的 `-32602` 必须原样上抛，
/// 权限模式类的 `-32602` 继续交给 `mode_unavailable` 走单次重启分支。
pub(super) fn load_session_recoverable(error: &str, last: Option<&AcpErrorInfo>) -> bool {
    if looks_like_missing_session(error) {
        return true;
    }
    match last {
        Some(info) => info.code == -32602 && !mode_unavailable(info),
        None => false,
    }
}

/// 聊天专用工作目录：数据目录下的 `doubao-chat`。**固定路径**，不接受调用方覆盖；
/// ACP 的 `cwd`、`session/load` 和文件工具都落到这里。
pub(super) fn chat_workspace() -> Result<PathBuf, String> {
    let directory = crate::paths::data_root().join("doubao-chat");
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("无法创建豆包聊天工作目录：{error}"))?;
    Ok(normalize_workspace_path(&directory))
}

/// 统一聊天工作目录的盘符/目录大小写。
///
/// 同一个数据目录会因为启动方式不同而出现 `E:\maltese2\data\doubao-chat` 与
/// `E:\Maltese2\data\doubao-chat` 两种写法（`paths.log` 实测两种都出现过）。
/// 豆包 CLI 把 `session/load` 的 `cwd` 与会话记录的 cwd 做严格比较，写法不一致就回
/// `-32602 Invalid params: ... belongs to a different working directory`，进而让整轮聊天
/// 失败。这里用 `fs::canonicalize` 取文件系统上的真实大小写。只影响交给 CLI 的 cwd，
/// **不改变数据目录位置**；取不到就原样返回，绝不阻断聊天。
pub(super) fn normalize_workspace_path(path: &Path) -> PathBuf {
    match std::fs::canonicalize(path) {
        Ok(canonical) => strip_verbatim_prefix(canonical),
        Err(_) => path.to_path_buf(),
    }
}

/// 去掉 Windows verbatim 前缀（`\\?\C:\...` → `C:\...`，`\\?\UNC\srv\share` → `\\srv\share`），
/// 避免把 `\\?\` 形态的 cwd 交给 CLI。
pub(super) fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(text) = path.to_str() else {
        return path;
    };
    let stripped = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        return path;
    };
    PathBuf::from(stripped)
}
