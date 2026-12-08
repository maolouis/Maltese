//! T-19-S2：DSH 统一启动器、脱敏诊断日志与「测试 DSH」自检。
//!
//! 约束（见 `docs/research-t19-dsh-backend.md`）：
//! - 日志只记元数据：时间、requestId、exit code、错误码、耗时、session 是否存在、
//!   stderr 前 4 行脱敏摘要；绝不记 prompt、记忆上下文、回复正文与密钥。
//! - 诊断日志开关默认 `errors`（只记失败），可设 `off` 完全关闭；成功对话默认不落盘。
//! - 路径统一用 `<data>` / `<home>` / `<appdata>` 占位，避免泄漏本机目录名。
//! - 桌宠聊天与 Agent Hub 共用同一套 CLI 解析与凭据 patch，旧配置里裸
//!   `dsh.cmd` 在读取时迁移为绝对路径并显式补 `--patch`，用户手动覆盖不动。

use serde::{Deserialize, Serialize};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

pub(crate) use crate::dsh_launcher::dsh_command;
use crate::dsh_redact::{sanitize_line, stderr_lines, stderr_lines_for};

pub(crate) const LOG_FILE: &str = "dsh-chat.log";
pub(crate) const CHAT_TIMEOUT: Duration = Duration::from_secs(120);
const VERSION_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_SUMMARY_LINES: usize = 4;
const LOG_MODE_ENV: &str = "MALTESE_DSH_DIAG_LOG";
const SETTINGS_FILE: &str = "diagnostics.json";

/// 诊断日志开关。默认 `Errors`：成功聊天不落盘，只有失败才留一条，
/// 既能排障又不把日常对话写进磁盘。`Off` 完全不写，`All` 连成功也写。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DshLogMode {
    Off,
    #[default]
    Errors,
    All,
}

impl DshLogMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Errors => "errors",
            Self::All => "all",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "off" | "0" | "false" | "no" | "never" => Some(Self::Off),
            "errors" | "error" | "failures" | "failure" => Some(Self::Errors),
            "all" | "on" | "1" | "true" | "always" => Some(Self::All),
            _ => None,
        }
    }

    pub(crate) fn allows(self, code: &str) -> bool {
        match self {
            Self::Off => false,
            Self::Errors => code != "DSH_OK",
            Self::All => true,
        }
    }
}

#[derive(Serialize, Deserialize)]
struct DshLogSettings {
    #[serde(default)]
    mode: DshLogMode,
}

fn log_mode_path(root: &Path) -> PathBuf {
    root.join("dsh-chat").join(SETTINGS_FILE)
}

/// 开关优先级：环境变量 > `<数据目录>\dsh-chat\diagnostics.json` > 默认 `errors`。
fn log_mode(root: &Path) -> DshLogMode {
    if let Ok(value) = std::env::var(LOG_MODE_ENV) {
        if let Some(mode) = DshLogMode::parse(&value) {
            return mode;
        }
    }
    std::fs::read_to_string(log_mode_path(root))
        .ok()
        .and_then(|raw| serde_json::from_str::<DshLogSettings>(&raw).ok())
        .map(|settings| settings.mode)
        .unwrap_or_default()
}

fn write_log_mode(root: &Path, mode: DshLogMode) -> std::io::Result<()> {
    let directory = root.join("dsh-chat");
    std::fs::create_dir_all(&directory)?;
    let text = serde_json::to_string_pretty(&DshLogSettings { mode })
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error.to_string()))?;
    std::fs::write(directory.join(SETTINGS_FILE), format!("{text}\n"))
}

/// DSH 账号路由补丁：默认 `deepseek-official` 需要 `DEEPSEEK_API_KEY`，
/// 没配过的机器会直接 `MISSING_CREDENTIAL`；这里改用桌面端登录后的账号路由。
const CREDENTIAL_PATCH: &str = "\
- id: credentials
  disabled: false
- id: authorization
  disabled: false
- id: deepseek-account
  disabled: false
# 默认路由 deepseek-official 需要 DEEPSEEK_API_KEY，没配过的机器会直接
# MISSING_CREDENTIAL，聊天就完全用不了；这里改用桌面端登录后的账号路由。
- id: agent-default-model
  config:
    provider: deepseek-account
    model: deepseek-flash
";

/// 解析 DSH CLI：`MALTESE_DSH_CLI` → `%LOCALAPPDATA%` → `E:\dsh` → `Program Files`。
/// 返回绝对路径，后续不再依赖 PATH 与裸 `dsh.cmd`。
pub(crate) fn dsh_cli() -> Result<PathBuf, String> {
    if let Ok(value) = std::env::var("MALTESE_DSH_CLI") {
        let path = PathBuf::from(value);
        if path.is_file() {
            return Ok(path);
        }
    }
    let mut candidates = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(local)
                .join("Programs")
                .join("DeepSeek Harness")
                .join("resources/runtime/cli/bin/dsh.cmd"),
        );
    }
    candidates.push(PathBuf::from(r"E:\dsh\resources\runtime\cli\bin\dsh.cmd"));
    candidates.push(PathBuf::from(
        r"C:\Program Files\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd",
    ));
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            "没找到 DSH CLI。请安装 DeepSeek Harness，或设置环境变量 MALTESE_DSH_CLI 指向 dsh.cmd。"
                .into()
        })
}

/// 凭据补丁固定路径（不写盘）：`<数据目录>\dsh-chat\headless-credentials.yml`。
pub(crate) fn credential_patch_path() -> PathBuf {
    crate::paths::data_root()
        .join("dsh-chat")
        .join("headless-credentials.yml")
}

/// 确保凭据补丁存在且内容一致；内容不同才重写，避免无谓改 mtime。
pub(crate) fn credential_patch() -> Result<PathBuf, String> {
    if let Ok(value) = std::env::var("MALTESE_DSH_CHAT_PATCH") {
        let path = PathBuf::from(value);
        if path.is_file() {
            return Ok(path);
        }
    }
    let directory = crate::paths::data_root().join("dsh-chat");
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("无法创建 DSH 聊天配置目录：{error}"))?;
    let path = directory.join("headless-credentials.yml");
    let needs_write = std::fs::read_to_string(&path)
        .map(|current| current != CREDENTIAL_PATCH)
        .unwrap_or(true);
    if needs_write {
        std::fs::write(&path, CREDENTIAL_PATCH)
            .map_err(|error| format!("无法写入 DSH 凭据补丁：{error}"))?;
    }
    Ok(path)
}

/// 旧配置迁移只认「裸 dsh.cmd / dsh」；用户填了绝对路径或自定义命令时不覆盖。
pub(crate) fn is_legacy_dsh_command(command: &str) -> bool {
    let trimmed = command.trim().to_ascii_lowercase();
    trimmed == "dsh.cmd" || trimmed == "dsh"
}

/// 纯函数：把解析结果与补丁写回配置（不碰文件系统），返回是否发生改动。
/// 供单测直接验证，不需要真实安装 DSH。
pub(crate) fn apply_dsh_launcher(
    command: &mut String,
    args: &mut Vec<String>,
    resolved: &Path,
    patch: &Path,
) -> bool {
    let mut changed = false;
    if is_legacy_dsh_command(command) && resolved.is_file() {
        *command = resolved.display().to_string();
        changed = true;
    }
    if !args.iter().any(|arg| arg == "--patch") {
        // 启动器选项必须在 profile 名之前；放到 headless 后面会被当成 app 参数。
        args.insert(0, patch.display().to_string());
        args.insert(0, "--patch".to_string());
        changed = true;
    }
    changed
}

/// 迁移一条旧 DSH 配置：裸命令 → 绝对路径 + 显式 `--patch`。
pub(crate) fn migrate_legacy_dsh(command: &mut String, args: &mut Vec<String>) -> bool {
    if !is_legacy_dsh_command(command) {
        return false;
    }
    let Ok(resolved) = dsh_cli() else {
        return false;
    };
    apply_dsh_launcher(command, args, &resolved, &credential_patch_path())
}

/// 一次 DSH 运行的诊断上下文（写日志用）。
#[derive(Clone, Copy, Debug)]
pub(crate) struct DshLog<'a> {
    pub kind: &'a str,
    pub request_id: Option<&'a str>,
    pub session: bool,
    pub retry: bool,
    /// 仅用于从 stderr 里擦除意外回显的 prompt；本身绝不写进日志。
    pub prompt: Option<&'a str>,
}

/// 落盘的一条脱敏记录。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DshLogEntry {
    pub at: u64,
    pub kind: String,
    pub request_id: String,
    pub exit_code: Option<i32>,
    pub code: String,
    pub duration_ms: u64,
    pub session: bool,
    #[serde(default)]
    pub retry: bool,
    #[serde(default)]
    pub stderr: Vec<String>,
}

/// 把一次 DSH 运行追加到 `<数据目录>\dsh-chat.log`。写盘失败只 eprintln，不阻塞聊天。
pub(crate) fn log_run(
    ctx: &DshLog<'_>,
    exit_code: Option<i32>,
    code: &str,
    duration_ms: u64,
    stderr: &str,
) {
    let root = crate::paths::data_root();
    let mode = log_mode(&root);
    if !mode.allows(code) {
        return;
    }
    let entry = DshLogEntry {
        at: crate::usage::now_seconds(),
        kind: ctx.kind.to_string(),
        request_id: sanitize_line(&log_request_id(ctx.request_id), &root),
        exit_code,
        code: code.to_string(),
        duration_ms,
        session: ctx.session,
        retry: ctx.retry,
        stderr: stderr_lines_for(stderr, &root, ctx.prompt),
    };
    if let Err(error) = write_entry(&root, mode, &entry) {
        eprintln!("[dsh-diag] 写入诊断日志失败：{error}");
    }
}

/// 开关判定与写盘分开，单测可以传临时目录，不碰真实数据目录。
fn write_entry(dir: &Path, mode: DshLogMode, entry: &DshLogEntry) -> std::io::Result<bool> {
    if !mode.allows(&entry.code) {
        return Ok(false);
    }
    append_entry(dir, entry)?;
    Ok(true)
}

/// 追加写入（`dir` 显式传入，便于单测隔离，不碰真实数据目录）。
pub(crate) fn append_entry(dir: &Path, entry: &DshLogEntry) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(LOG_FILE);
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    let line = serde_json::to_string(entry)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error.to_string()))?;
    writeln!(file, "{line}")
}

/// 「清空诊断日志」命令：删文件即可，不存在视为成功。
#[tauri::command]
pub async fn dsh_clear_log() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        let path = crate::paths::data_root().join(LOG_FILE);
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("无法清空 DSH 诊断日志：{error}")),
        }
    })
    .await
    .map_err(|error| format!("清空 DSH 诊断日志线程失败：{error}"))?
}

/// 读取当前日志开关，供设置页显示。
#[tauri::command]
pub async fn dsh_log_mode() -> Result<String, String> {
    Ok(log_mode(&crate::paths::data_root()).as_str().to_string())
}

/// 设置日志开关：`off` / `errors`（默认）/ `all`，写进数据目录的 settings。
#[tauri::command]
pub async fn dsh_set_log_mode(mode: String) -> Result<String, String> {
    let parsed = DshLogMode::parse(&mode)
        .ok_or_else(|| "DSH 日志开关只支持 off / errors / all。".to_string())?;
    let root = crate::paths::data_root();
    tauri::async_runtime::spawn_blocking(move || {
        write_log_mode(&root, parsed)
            .map(|_| parsed.as_str().to_string())
            .map_err(|error| format!("无法保存 DSH 日志开关：{error}"))
    })
    .await
    .map_err(|error| format!("保存 DSH 日志开关线程失败：{error}"))?
}

fn log_request_id(input: Option<&str>) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    if let Some(value) = input.map(str::trim).filter(|value| !value.is_empty()) {
        return value.to_string();
    }
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    format!("dsh-{millis}-{}", COUNTER.fetch_add(1, Ordering::Relaxed))
}

/// 把 DSH 失败文本归类成稳定的 `DSH_*` 码（用于日志与自检，不改聊天文案）。
pub(crate) fn classify_failure(exit_code: Option<i32>, stderr: &str) -> String {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("missing_credential") {
        "DSH_MISSING_CREDENTIAL".into()
    } else if lower.contains("session") && lower.contains("does not exist") {
        "DSH_SESSION_EXPIRED".into()
    } else if lower.contains("enoent") || lower.contains("failed to read overlay") {
        "DSH_PATCH_MISSING".into()
    } else if lower.contains("eperm") || lower.contains("cordis.yml") {
        "DSH_PROFILE_UNWRITABLE".into()
    } else {
        match exit_code {
            Some(code) => format!("DSH_EXIT_{code}"),
            None => "DSH_UNKNOWN".into(),
        }
    }
}

/// 凭据补丁失败的错误码：目录创建失败与内容写入失败分开。
pub(crate) fn classify_patch_error(error: &str) -> &'static str {
    if error.contains("无法创建") {
        "DSH_PATCH_DIR_UNWRITABLE"
    } else {
        "DSH_PATCH_WRITE_FAILED"
    }
}

/// 自检 headless 步骤的纯判定：退出 0 且 `final.text` 非空才算 DSH_OK。
pub(crate) fn headless_status_code(exit_code: Option<i32>, stderr: &str, stdout: &str) -> String {
    if exit_code == Some(0) {
        if crate::dsh_chat::parse_output(stdout).text.trim().is_empty() {
            "DSH_EMPTY_FINAL".into()
        } else {
            "DSH_OK".into()
        }
    } else {
        classify_failure(exit_code, stderr)
    }
}

/// 「测试 DSH」返回体：版本、耗时、成功/失败码与最多 4 行脱敏摘要。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DshSelfTest {
    pub ok: bool,
    pub version: String,
    pub duration_ms: u64,
    pub code: String,
    pub summary: Vec<String>,
}

/// 跑一次 `--version` + 一条最短 headless+patch 消息。只在调用时消耗一次模型调用。
#[tauri::command]
pub async fn dsh_selftest() -> Result<DshSelfTest, String> {
    tauri::async_runtime::spawn_blocking(run_selftest)
        .await
        .map_err(|error| format!("DSH 自检线程失败：{error}"))
}

pub(crate) fn run_selftest() -> DshSelfTest {
    let started = Instant::now();
    let root = crate::paths::data_root();
    let mut summary = Vec::new();

    let cli = match dsh_cli() {
        Ok(path) => path,
        Err(error) => {
            summary.push(sanitize_line(&error, &root));
            return finish_selftest(
                started,
                String::new(),
                "DSH_CLI_NOT_FOUND",
                summary,
                None,
                "",
            );
        }
    };
    let patch = match credential_patch() {
        Ok(path) => path,
        Err(error) => {
            summary.push(sanitize_line(&error, &root));
            let code = classify_patch_error(&error);
            return finish_selftest(started, String::new(), code, summary, None, "");
        }
    };

    let version_run = capture(&cli, &["--version".to_string()], VERSION_TIMEOUT);
    let version = first_nonempty(&version_run.stdout)
        .or_else(|| first_nonempty(&version_run.stderr))
        .map(|line| sanitize_line(&line, &root))
        .unwrap_or_default();
    summary.push(format!(
        "--version exit={:?} / {} ms",
        version_run.exit, version_run.duration_ms
    ));
    if version_run.timed_out {
        return finish_selftest(
            started,
            version,
            "DSH_TIMEOUT",
            summary,
            version_run.exit,
            &version_run.stderr,
        );
    }
    if let Some(error) = version_run.spawn_error.as_deref() {
        summary.push(sanitize_line(error, &root));
        return finish_selftest(
            started,
            version,
            "DSH_SPAWN_FAILED",
            summary,
            version_run.exit,
            &version_run.stderr,
        );
    }
    if version_run.exit != Some(0) {
        summary.extend(stderr_lines(&version_run.stderr, &root));
        return finish_selftest(
            started,
            version,
            "DSH_VERSION_FAILED",
            summary,
            version_run.exit,
            &version_run.stderr,
        );
    }

    let args = vec![
        "--patch".to_string(),
        patch.display().to_string(),
        "--profile".to_string(),
        "headless".to_string(),
        "--json".to_string(),
        "hi".to_string(),
    ];
    let run = capture(&cli, &args, CHAT_TIMEOUT);
    summary.push(format!(
        "headless exit={:?} / {} ms",
        run.exit, run.duration_ms
    ));
    let code = if run.timed_out {
        "DSH_TIMEOUT".to_string()
    } else if let Some(error) = run.spawn_error.as_deref() {
        summary.push(sanitize_line(error, &root));
        "DSH_SPAWN_FAILED".to_string()
    } else {
        headless_status_code(run.exit, &run.stderr, &run.stdout)
    };
    if code != "DSH_OK" {
        summary.extend(stderr_lines(&run.stderr, &root));
    }
    finish_selftest(started, version, &code, summary, run.exit, &run.stderr)
}

fn finish_selftest(
    started: Instant,
    version: String,
    code: &str,
    mut summary: Vec<String>,
    exit_code: Option<i32>,
    stderr: &str,
) -> DshSelfTest {
    summary.truncate(MAX_SUMMARY_LINES);
    let result = DshSelfTest {
        ok: code == "DSH_OK",
        version,
        duration_ms: started.elapsed().as_millis() as u64,
        code: code.to_string(),
        summary,
    };
    log_run(
        &DshLog {
            kind: "selftest",
            request_id: None,
            session: false,
            retry: false,
            prompt: None,
        },
        exit_code,
        &result.code,
        result.duration_ms,
        stderr,
    );
    result
}

fn first_nonempty(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string)
}

struct Capture {
    exit: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
    spawn_error: Option<String>,
    duration_ms: u64,
}

/// 无流式需求的短命令捕获：并发读 stdout/stderr，带超时与 CREATE_NO_WINDOW。
fn capture(cli: &Path, args: &[String], timeout: Duration) -> Capture {
    let started = Instant::now();
    let mut command = match dsh_command(cli, args) {
        Ok(command) => command,
        Err(error) => {
            return Capture {
                exit: None,
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
                spawn_error: Some(error),
                duration_ms: started.elapsed().as_millis() as u64,
            }
        }
    };
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Capture {
                exit: None,
                stdout: String::new(),
                stderr: String::new(),
                timed_out: false,
                spawn_error: Some(error.to_string()),
                duration_ms: started.elapsed().as_millis() as u64,
            }
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (stdout_tx, stdout_rx) = mpsc::channel();
    let (stderr_tx, stderr_rx) = mpsc::channel();
    if let Some(mut stdout) = stdout {
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stdout.read_to_string(&mut text);
            let _ = stdout_tx.send(text);
        });
    } else {
        let _ = stdout_tx.send(String::new());
    }
    if let Some(mut stderr) = stderr {
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stderr.read_to_string(&mut text);
            let _ = stderr_tx.send(text);
        });
    } else {
        let _ = stderr_tx.send(String::new());
    }

    let wait_started = Instant::now();
    let mut exit_code = None;
    let timed_out = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break false;
            }
            Ok(None) if wait_started.elapsed() < timeout => {
                std::thread::sleep(Duration::from_millis(60));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                break true;
            }
            Err(_) => break false,
        }
    };
    let stdout = stdout_rx
        .recv_timeout(Duration::from_secs(2))
        .unwrap_or_default();
    let stderr = stderr_rx
        .recv_timeout(Duration::from_secs(2))
        .unwrap_or_default();
    Capture {
        exit: exit_code,
        stdout,
        stderr,
        timed_out,
        spawn_error: None,
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

#[cfg(test)]
#[path = "dsh_diag_tests.rs"]
mod tests;
