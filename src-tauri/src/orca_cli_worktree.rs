//! T-39：把 Orca 的 folder 工作区解析成真实 Git 工作树后再激活。
//!
//! 背景：`orca worktree activate` 只接受 `<repo-id>::<path>`，folder id
//! （`folder:<uuid>`）会被 CLI 以 invalid_argument 拒绝。前端不能把
//! folder id 直接交给 activate；这里先 `worktree show` 取路径，再
//! `worktree list` 找同一路径（或所在工作树）的真实 id，解析不到明确
//! 报错并提示从 Orca 侧边栏打开，不静默。

use crate::orca_cli::{resolve_cli_path, run_action, run_read, CMD_TIMEOUT};
use serde_json::Value;

pub(crate) fn is_folder_workspace_id(worktree_id: &str) -> bool {
    worktree_id
        .trim()
        .to_ascii_lowercase()
        .starts_with("folder:")
}

/// 直接调用 `orca_activate_worktree` 时的守卫：folder id 只能走
/// `orca_open_worktree` 的解析入口，不能透传给 CLI activate。
pub(crate) fn validate_worktree_id(worktree_id: &str) -> Result<String, String> {
    let trimmed = worktree_id.trim();
    if trimmed.is_empty() {
        return Err("打开工作区失败：工作区 id 为空。".to_string());
    }
    if is_folder_workspace_id(trimmed) {
        return Err(
            "文件夹工作区不能直接激活，请先解析成 Git 工作树；解析失败时请从 Orca 侧边栏打开该工作区。"
                .to_string(),
        );
    }
    Ok(trimmed.to_string())
}

/// 统一 Windows 路径比较口径：反斜杠转正斜杠、去掉 `\\?\`/`//?/` 前缀、
/// 去掉末尾斜杠（保留 `C:/` 这类盘符根），最后转小写做大小写不敏感比较。
pub(crate) fn normalize_worktree_path(raw: &str) -> String {
    let mut text = raw.trim().replace('\\', "/");
    if let Some(stripped) = text.strip_prefix("//?/") {
        text = stripped.to_string();
    }
    if let Some(stripped) = text.strip_prefix("//./") {
        text = stripped.to_string();
    }
    while text.ends_with('/') && text.len() > 3 {
        text.pop();
    }
    text.to_lowercase()
}

pub(crate) fn path_is_same_or_beneath(parent: &str, child: &str) -> bool {
    if child == parent {
        return true;
    }
    child
        .strip_prefix(parent)
        .map_or(false, |rest| parent.ends_with('/') || rest.starts_with('/'))
}

/// 从 `orca worktree list --json` 的 `worktrees[]` 中，为一个 folder 路径
/// 找最具体的真实 git worktree id。只接受带 `::` 的 id，避免把另一种
/// folder 工作区再当成可激活目标；文件夹位于某个工作树内部时取最长的
/// 祖先路径，避免误选仓库主工作树。
pub(crate) fn pick_git_worktree_for_folder_path(
    worktrees: &[Value],
    folder_path: &str,
) -> Option<String> {
    let folder = normalize_worktree_path(folder_path);
    if folder.is_empty() {
        return None;
    }
    let mut best: Option<(usize, String)> = None;
    for worktree in worktrees {
        let Some(id) = worktree.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !id.contains("::") || is_folder_workspace_id(id) {
            continue;
        }
        let Some(path) = worktree.get("path").and_then(Value::as_str) else {
            continue;
        };
        let normalized = normalize_worktree_path(path);
        if normalized.is_empty() || !path_is_same_or_beneath(&normalized, &folder) {
            continue;
        }
        if best
            .as_ref()
            .map_or(true, |(best_len, _)| normalized.len() > *best_len)
        {
            best = Some((normalized.len(), id.to_string()));
        }
    }
    best.map(|(_, id)| id)
}

const FOLDER_WORKTREE_OPEN_HINT: &str =
    "文件夹工作区没有对应的 Git 工作树，无法从 Maltese 直接打开；请从 Orca 侧边栏打开该工作区。";

/// 先把 `folder:<uuid>` 经 `worktree show` 解析到路径，再从 `worktree list`
/// 找到同一路径（或该路径所在）的真实 git worktree id。任何一步失败都返回
/// 明确错误，不把 folder id 交给 `worktree activate`。
fn resolve_folder_worktree(worktree_id: &str) -> Result<String, String> {
    let Some(exe) = resolve_cli_path() else {
        return Err(
            "无法解析文件夹工作区：未检测到 Orca CLI；请从 Orca 侧边栏打开该工作区。".to_string(),
        );
    };
    let show = run_read(
        &exe,
        &[
            "worktree".to_string(),
            "show".to_string(),
            "--worktree".to_string(),
            worktree_id.to_string(),
            "--json".to_string(),
        ],
        "worktree show",
        CMD_TIMEOUT,
    )
    .map_err(|error| {
        format!(
            "读取文件夹工作区失败：{}；请从 Orca 侧边栏打开该工作区。",
            error.message
        )
    })?;
    let folder_path = show
        .pointer("/worktree/path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if folder_path.is_empty() {
        return Err(FOLDER_WORKTREE_OPEN_HINT.to_string());
    }

    let list = run_read(
        &exe,
        &[
            "worktree".to_string(),
            "list".to_string(),
            "--json".to_string(),
        ],
        "worktree list",
        CMD_TIMEOUT,
    )
    .map_err(|error| {
        format!(
            "读取工作区列表失败：{}；请从 Orca 侧边栏打开该工作区。",
            error.message
        )
    })?;
    let worktrees = list
        .get("worktrees")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            "读取工作区列表失败：Orca CLI 未返回 worktrees；请从 Orca 侧边栏打开该工作区。"
                .to_string()
        })?;
    pick_git_worktree_for_folder_path(worktrees, folder_path)
        .ok_or_else(|| FOLDER_WORKTREE_OPEN_HINT.to_string())
}

fn activate_worktree_blocking(worktree_id: String) -> Result<(), String> {
    run_action(
        vec![
            "worktree".to_string(),
            "activate".to_string(),
            "--worktree".to_string(),
            worktree_id,
            "--json".to_string(),
        ],
        "worktree activate",
    )
}

#[tauri::command]
pub async fn orca_activate_worktree(worktree_id: String) -> Result<(), String> {
    let worktree_id = validate_worktree_id(&worktree_id)?;
    tauri::async_runtime::spawn_blocking(move || activate_worktree_blocking(worktree_id))
        .await
        .map_err(|error| format!("打开工作区失败：{error}"))?
}

/// 打开工作区的统一入口：git worktree 直接激活；folder 工作区先解析成
/// 真实 git worktree id 再激活，解析失败给出从 Orca 侧边栏打开的提示。
#[tauri::command]
pub async fn orca_open_worktree(worktree_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = worktree_id.trim().to_string();
        if trimmed.is_empty() {
            return Err("打开工作区失败：工作区 id 为空。".to_string());
        }
        let target = if is_folder_workspace_id(&trimmed) {
            resolve_folder_worktree(&trimmed)?
        } else {
            trimmed
        };
        activate_worktree_blocking(target)
    })
    .await
    .map_err(|error| format!("打开工作区失败：{error}"))?
}
