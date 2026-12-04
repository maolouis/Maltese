//! Orca 只读监控：通过本机 `orca` CLI 的 JSON 输出汇总健康、待审批、运行中和模型额度。
//!
//! 边界（Item #76）：
//! - 只允许只读白名单命令；写命令/未知参数一律拒绝，不拼 shell。
//! - `needs_you` 是待审批唯一口径：只读 `result.items[]`，不把 `counts` / `waiting` 当审批。
//! - 模型消耗只读 `account list` 的 `rateLimits`；不读本地用量 JSON、不抓外部网页、不造 token。
//! - 日志只记命令名、耗时、退出码；不打印参数值、账号、标题正文或 SDP。

use crate::orca_cli_data::{
    agents_truncated, error_health, mark_unreachable_bots, missing_cli_snapshot, parallel_map,
    parse_bot_names, parse_health, parse_rate_limits, parse_terminals, parse_working_agents,
    parse_worktrees, scan_approvals, truncate_text, unreachable_bot_count, CliError, OrcaApprovals,
    OrcaRunning, OrcaSnapshot, OrcaTerminal, OrcaUsage,
};
use serde_json::Value;
use std::{
    collections::HashMap,
    env, fs,
    io::Read,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{mpsc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub(crate) const CMD_TIMEOUT: Duration = Duration::from_secs(9);
const SNAPSHOT_BUDGET: Duration = Duration::from_secs(30);
const CACHE_TTL: Duration = Duration::from_secs(60);
const MAX_WORKERS: usize = 6;
const MAX_TERMINAL_WORKTREES: usize = 12;
const MAX_STDOUT_BYTES: usize = 512 * 1024;
const MAX_STDERR_BYTES: usize = 8 * 1024;

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

fn usable_exe(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) => ext.eq_ignore_ascii_case("exe"),
        None => true,
    }
}

fn find_on_path(name: &str) -> Option<PathBuf> {
    let path = env::var_os("PATH")?;
    for directory in env::split_paths(&path) {
        let candidate = directory.join(format!("{name}.exe"));
        if usable_exe(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn settings_cli_path() -> Option<PathBuf> {
    let file = crate::paths::data_root().join("orca-cli-path.txt");
    let text = fs::read_to_string(file).ok()?;
    let candidate = PathBuf::from(text.trim().trim_matches('"'));
    usable_exe(&candidate).then_some(candidate)
}

fn common_cli_path() -> Option<PathBuf> {
    let local = env::var_os("LOCALAPPDATA")?;
    let base = PathBuf::from(local).join("Programs").join("orca");
    for relative in ["resources/bin/orca.exe", "orca.exe"] {
        let candidate = base.join(relative);
        if usable_exe(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// 解析顺序：`ORCA_CLI` → PATH 中的 `orca.exe` → 设置页自定义路径 → 本机常见路径。
fn resolve_cli_path() -> Option<PathBuf> {
    if let Ok(raw) = env::var("ORCA_CLI") {
        let value = raw.trim().trim_matches('"');
        if !value.is_empty() {
            let candidate = PathBuf::from(value);
            if usable_exe(&candidate) {
                return Some(candidate);
            }
            if !value.contains(['\\', '/']) {
                if let Some(found) = find_on_path(value) {
                    return Some(found);
                }
            }
        }
    }
    if let Some(found) = find_on_path("orca") {
        return Some(found);
    }
    settings_cli_path().or_else(common_cli_path)
}

fn truncate_bytes(bytes: &mut Vec<u8>, limit: usize) {
    if bytes.len() > limit {
        bytes.truncate(limit);
    }
}

struct CliRun {
    stdout: Vec<u8>,
    exit_code: Option<i32>,
    timed_out: bool,
}

fn run_cli(
    exe: &Path,
    args: &[String],
    timeout: Duration,
    label: &str,
) -> Result<CliRun, CliError> {
    let started = Instant::now();
    let mut command = Command::new(exe);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW);
    let mut child = command
        .spawn()
        .map_err(|_| CliError::new("spawn", "无法启动 Orca CLI"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (sender, receiver) = mpsc::channel::<(bool, Vec<u8>)>();

    if let Some(mut pipe) = stdout {
        let sender = sender.clone();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            truncate_bytes(&mut bytes, MAX_STDOUT_BYTES);
            let _ = sender.send((true, bytes));
        });
    }
    if let Some(mut pipe) = stderr {
        let sender = sender.clone();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            truncate_bytes(&mut bytes, MAX_STDERR_BYTES);
            let _ = sender.send((false, bytes));
        });
    }
    drop(sender);

    let mut timed_out = false;
    let mut exit_code = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => {}
            Err(_) => break,
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            timed_out = true;
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }
    let _ = child.wait();

    let mut stdout = Vec::new();
    let collect_deadline = Instant::now() + Duration::from_millis(1500);
    for _ in 0..2 {
        let remaining = collect_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match receiver.recv_timeout(remaining) {
            Ok((is_stdout, bytes)) if is_stdout => stdout = bytes,
            Ok(_) => {}
            Err(_) => break,
        }
    }

    eprintln!(
        "[orca-cli] cmd={} ms={} exit={} timeout={}",
        label,
        started.elapsed().as_millis(),
        exit_code.unwrap_or(-1),
        timed_out
    );
    Ok(CliRun {
        stdout,
        exit_code,
        timed_out,
    })
}

fn error_message(error: Option<&Value>) -> String {
    match error {
        Some(Value::String(text)) => truncate_text(text, 200),
        Some(Value::Object(map)) => {
            let message = map.get("message").and_then(Value::as_str).unwrap_or("");
            let code = map.get("code").and_then(Value::as_str).unwrap_or("");
            if !message.is_empty() {
                truncate_text(message, 200)
            } else if !code.is_empty() {
                format!("Orca CLI 返回错误（{code}）")
            } else {
                "Orca CLI 返回错误".to_string()
            }
        }
        _ => "Orca CLI 返回错误".to_string(),
    }
}

fn parse_envelope(bytes: &[u8]) -> Result<Value, CliError> {
    let text = String::from_utf8_lossy(bytes);
    let value: Value = serde_json::from_str(text.trim())
        .map_err(|_| CliError::new("invalid_json", "Orca CLI 输出不是有效 JSON"))?;
    if value.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(CliError::new(
            "cli_error",
            &error_message(value.get("error")),
        ));
    }
    Ok(value.get("result").cloned().unwrap_or(Value::Null))
}

pub(crate) fn run_read(
    exe: &Path,
    args: &[String],
    label: &str,
    timeout: Duration,
) -> Result<Value, CliError> {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    if !is_allowed_read_args(&refs) {
        return Err(CliError::new("blocked", "Orca 命令不在只读白名单内"));
    }
    let run = run_cli(exe, args, timeout, label)?;
    if run.timed_out {
        return Err(CliError::new("timeout", "Orca CLI 响应超时"));
    }
    if run.exit_code != Some(0) {
        return Err(CliError::new(
            "exit",
            &format!("Orca CLI 退出码 {}", run.exit_code.unwrap_or(-1)),
        ));
    }
    parse_envelope(&run.stdout)
}

/// 只读命令白名单。参数结构必须完全匹配，多余 token / 写命令一律拒绝。
pub fn is_allowed_read_args(args: &[&str]) -> bool {
    match args {
        ["status", "--json"] => true,
        ["bot", "list", "--json"] => true,
        ["bot", "item", "list", "--bot", bot, "--status", "needs_you", "--json"] => {
            !bot.trim().is_empty() && !bot.starts_with('-')
        }
        ["bot", "item", "show", uid, "--json"] => !uid.trim().is_empty() && !uid.starts_with('-'),
        ["agent", "list", "--json"] => true,
        ["worktree", "ps", "--json", "--limit", "50"] => true,
        ["terminal", "list", "--worktree", worktree, "--json"] => {
            !worktree.trim().is_empty() && !worktree.starts_with('-')
        }
        ["account", "list", "--json"] => true,
        _ => false,
    }
}

/// 用户点击触发的动作白名单：工作区、终端、启动 Orca；可选 `--json` 仅用于解析结果。
pub fn is_allowed_action_args(args: &[&str]) -> bool {
    match args {
        ["worktree", "activate", "--worktree", worktree]
        | ["worktree", "activate", "--worktree", worktree, "--json"] => {
            !worktree.trim().is_empty() && !worktree.starts_with('-')
        }
        ["terminal", "switch", "--terminal", handle]
        | ["terminal", "switch", "--terminal", handle, "--json"] => {
            !handle.is_empty()
                && handle.starts_with("term_")
                && handle
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
        }
        ["open"] | ["open", "--json"] => true,
        _ => false,
    }
}

fn run_jobs(
    exe: &Path,
    jobs: Vec<(&'static str, Vec<String>)>,
    deadline: Instant,
) -> HashMap<&'static str, Result<Value, CliError>> {
    let mut output = HashMap::new();
    thread::scope(|scope| {
        let mut handles = Vec::new();
        for (label, args) in jobs {
            handles.push((
                label,
                scope.spawn(move || {
                    let remaining = deadline
                        .saturating_duration_since(Instant::now())
                        .min(CMD_TIMEOUT);
                    if remaining.is_zero() {
                        return Err(CliError::new("timeout", "快照预算已用完"));
                    }
                    run_read(exe, &args, label, remaining)
                }),
            ));
        }
        for (label, handle) in handles {
            output.insert(
                label,
                handle
                    .join()
                    .unwrap_or_else(|_| Err(CliError::new("panic", "Orca CLI 调用异常"))),
            );
        }
    });
    output
}

fn describe_error(label: &str, error: &CliError) -> String {
    format!("{label}: {}", error.code)
}

fn build_snapshot_live(deadline: Instant) -> OrcaSnapshot {
    let Some(exe) = resolve_cli_path() else {
        return missing_cli_snapshot("未检测到 Orca CLI", now_ms());
    };
    let mut errors = Vec::new();
    let jobs = vec![
        ("status", vec!["status".to_string(), "--json".to_string()]),
        (
            "bot list",
            vec!["bot".to_string(), "list".to_string(), "--json".to_string()],
        ),
        (
            "agent list",
            vec![
                "agent".to_string(),
                "list".to_string(),
                "--json".to_string(),
            ],
        ),
        (
            "worktree ps",
            vec![
                "worktree".to_string(),
                "ps".to_string(),
                "--json".to_string(),
                "--limit".to_string(),
                "50".to_string(),
            ],
        ),
        (
            "account list",
            vec![
                "account".to_string(),
                "list".to_string(),
                "--json".to_string(),
            ],
        ),
    ];
    let results = run_jobs(&exe, jobs, deadline);

    let health = match results.get("status") {
        Some(Ok(value)) => parse_health(value, &exe),
        Some(Err(error)) => {
            errors.push(describe_error("status", error));
            error_health("读取 Orca 状态失败")
        }
        None => error_health("读取 Orca 状态失败"),
    };

    // 待审批：先取 bot 清单，再按 bot 并发扫描 needs_you；失败计入 failed，不归零。
    let approvals = match results.get("bot list") {
        Some(Ok(value)) => {
            let bots = parse_bot_names(value);
            let unreachable = unreachable_bot_count(value);
            let mut scan = scan_approvals(&exe, &bots, deadline);
            mark_unreachable_bots(&mut scan, unreachable);
            if scan.failed > 0 {
                errors.push(format!(
                    "bot item list: {}/{} 失败",
                    scan.failed, scan.scanned
                ));
            }
            if unreachable > 0 {
                errors.push(format!("bot list: {unreachable} 个 bot 不可达"));
            }
            OrcaApprovals {
                items: scan.items,
                scanned_bots: scan.scanned,
                failed_bots: scan.failed,
                message: scan.message,
            }
        }
        Some(Err(error)) => {
            errors.push(describe_error("bot list", error));
            OrcaApprovals {
                items: Vec::new(),
                scanned_bots: 0,
                failed_bots: 0,
                message: Some("无法读取 bot 清单，待审批数量未知".to_string()),
            }
        }
        None => OrcaApprovals {
            items: Vec::new(),
            scanned_bots: 0,
            failed_bots: 0,
            message: Some("无法读取 bot 清单，待审批数量未知".to_string()),
        },
    };

    let agent_result = results.get("agent list");
    let (mut working, agent_truncated) = match agent_result {
        Some(Ok(value)) => (parse_working_agents(value), agents_truncated(value)),
        Some(Err(error)) => {
            errors.push(describe_error("agent list", error));
            (Vec::new(), true)
        }
        None => (Vec::new(), true),
    };
    let (worktree_map, worktree_truncated) = match results.get("worktree ps") {
        Some(Ok(value)) => parse_worktrees(value),
        Some(Err(error)) => {
            errors.push(describe_error("worktree ps", error));
            (HashMap::new(), true)
        }
        None => (HashMap::new(), true),
    };
    let mut running_message = if agent_result.map_or(false, |item| item.is_err())
        || results
            .get("worktree ps")
            .map_or(false, |item| item.is_err())
    {
        Some("运行中数据不完整".to_string())
    } else {
        None
    };

    let terminal_ids: Vec<String> = {
        let mut ids: Vec<String> = working
            .iter()
            .map(|agent| agent.worktree_id.clone())
            .filter(|id| !id.is_empty())
            .collect();
        ids.sort();
        ids.dedup();
        ids.truncate(MAX_TERMINAL_WORKTREES);
        ids
    };
    let terminal_results = parallel_map(&terminal_ids, MAX_WORKERS, deadline, |worktree_id| {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .min(CMD_TIMEOUT);
        if remaining.is_zero() {
            return Err(CliError::new("timeout", "快照预算已用完"));
        }
        let args = vec![
            "terminal".to_string(),
            "list".to_string(),
            "--worktree".to_string(),
            worktree_id.clone(),
            "--json".to_string(),
        ];
        run_read(&exe, &args, "terminal list", remaining)
    });
    let mut terminal_map: HashMap<String, Vec<OrcaTerminal>> = HashMap::new();
    let mut terminal_failures = 0usize;
    for (index, result) in terminal_results.into_iter().enumerate() {
        let worktree_id = &terminal_ids[index];
        match result {
            Some(Ok(value)) => {
                terminal_map.insert(worktree_id.clone(), parse_terminals(&value, worktree_id));
            }
            _ => terminal_failures += 1,
        }
    }
    if terminal_failures > 0 {
        errors.push(format!("terminal list: {terminal_failures} 个工作区失败"));
        running_message = Some("部分终端信息读取失败".to_string());
    }
    for agent in &mut working {
        if let Some(info) = worktree_map.get(&agent.worktree_id) {
            agent.worktree_name = info.display_name.clone();
            agent.repo = info.repo.clone();
            agent.branch = info.branch.clone();
            agent.path = info.path.clone();
        }
        agent.terminals = terminal_map
            .get(&agent.worktree_id)
            .cloned()
            .unwrap_or_default();
    }

    let usage = match results.get("account list") {
        Some(Ok(value)) => parse_rate_limits(value),
        Some(Err(error)) => {
            errors.push(describe_error("account list", error));
            OrcaUsage {
                providers: Vec::new(),
                all_unavailable: true,
                message: Some("额度读取失败".to_string()),
            }
        }
        None => OrcaUsage {
            providers: Vec::new(),
            all_unavailable: true,
            message: Some("未登录/额度不可用".to_string()),
        },
    };

    OrcaSnapshot {
        health,
        approvals,
        running: OrcaRunning {
            agents: working,
            truncated: worktree_truncated || agent_truncated,
            message: running_message,
        },
        usage,
        fetched_at: now_ms(),
        errors,
    }
}

static CACHE: OnceLock<Mutex<Option<(Instant, OrcaSnapshot)>>> = OnceLock::new();

fn cached_snapshot() -> Option<OrcaSnapshot> {
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let guard = cache.lock().unwrap_or_else(|error| error.into_inner());
    let (stored_at, snapshot) = guard.as_ref()?;
    if stored_at.elapsed() <= CACHE_TTL {
        Some(snapshot.clone())
    } else {
        None
    }
}

fn store_snapshot(snapshot: &OrcaSnapshot) {
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
    *guard = Some((Instant::now(), snapshot.clone()));
}

fn build_snapshot(refresh: bool) -> OrcaSnapshot {
    if !refresh {
        if let Some(cached) = cached_snapshot() {
            return cached;
        }
    }
    let snapshot = build_snapshot_live(Instant::now() + SNAPSHOT_BUDGET);
    store_snapshot(&snapshot);
    snapshot
}

fn run_action(args: Vec<String>, label: &str) -> Result<(), String> {
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    if !is_allowed_action_args(&refs) {
        return Err("Orca 动作不在允许列表内".to_string());
    }
    let Some(exe) = resolve_cli_path() else {
        return Err("未检测到 Orca CLI".to_string());
    };
    let run = run_cli(&exe, &args, CMD_TIMEOUT, label).map_err(|error| error.message)?;
    if run.timed_out {
        return Err("Orca CLI 响应超时".to_string());
    }
    if run.exit_code != Some(0) {
        return Err(format!("Orca CLI 退出码 {}", run.exit_code.unwrap_or(-1)));
    }
    if !run.stdout.is_empty() {
        if let Err(error) = parse_envelope(&run.stdout) {
            return Err(error.message);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn orca_snapshot(refresh: Option<bool>) -> Result<OrcaSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(build_snapshot(refresh.unwrap_or(false))))
        .await
        .map_err(|error| format!("读取 Orca 快照失败：{error}"))?
}

/// 校验前端传来的工作区 id。
///
/// Orca 的 folder 工作区 id 形如 `folder:<uuid>`，`orca worktree activate`
/// 只接受带 `::` 的 git worktree id；把 folder id 直接透传会被 CLI 以
/// `invalid_argument` 拒绝，用户只看到「打开工作区失败」。这里提前拒绝并
/// 给出可执行的指引，避免用户以为按钮坏了。
fn validate_worktree_id(worktree_id: &str) -> Result<String, String> {
    let trimmed = worktree_id.trim();
    if trimmed.is_empty() {
        return Err("打开工作区失败：工作区 id 为空。".to_string());
    }
    if trimmed.to_ascii_lowercase().starts_with("folder:") {
        return Err(
            "文件夹工作区不支持从 Maltese 直接打开，请从 Orca 侧边栏打开该工作区。".to_string(),
        );
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub async fn orca_activate_worktree(worktree_id: String) -> Result<(), String> {
    let worktree_id = validate_worktree_id(&worktree_id)?;
    tauri::async_runtime::spawn_blocking(move || {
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
    })
    .await
    .map_err(|error| format!("打开工作区失败：{error}"))?
}

#[tauri::command]
pub async fn orca_switch_terminal(handle: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_action(
            vec![
                "terminal".to_string(),
                "switch".to_string(),
                "--terminal".to_string(),
                handle,
                "--json".to_string(),
            ],
            "terminal switch",
        )
    })
    .await
    .map_err(|error| format!("切换终端失败：{error}"))?
}

#[tauri::command]
pub async fn orca_open() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_action(vec!["open".to_string(), "--json".to_string()], "open")
    })
    .await
    .map_err(|error| format!("启动 Orca 失败：{error}"))?
}

#[cfg(test)]
mod tests;
