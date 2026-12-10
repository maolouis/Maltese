//! 豆包 CLI 的安装/登录状态探测与登录控制台。
//!
//! T-43（D5）：本模块只负责“CLI 在哪、装没装、登没登录、怎么弹登录窗口”，
//! 不承载聊天 ACP 主链路；`doubao_chat.rs` 只保留聊天调用与进程管理。
//!
//! 2.0.9.1：登录态不再只看 `loggedIn` 布尔值。CLI 2.36.2 的 `auth status`
//! 可能返回 `login_required` / `enterprise_required` / `auth_unavailable`，
//! 只看文本会把“企业账号门槛 / 安全存储故障”都误判成“未登录”，形成点登录死循环。
//! 这里按退出码 + 错误 token 做 5 态分类，前端再按状态给不同的下一步。
//!
//! 安全边界：
//! - 安装只给固定 npm 包名，绝不自动执行 npm/shell；
//! - 登录只对已解析到的本地 CLI 执行固定 `login` 子命令，不接管道、不转发凭据；
//! - 返回给前端的只有 installed/path/version/loggedIn/authState/fixCommand/message，
//!   不含 auth 原文、用户 ID、设备 ID、token；诊断字段只写脱敏日志。

use serde::Serialize;
use std::{
    io::{self, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

use crate::doubao_auth_diag::{
    auth_error_token, login_dir_exists, login_fix_command, redact_user_path,
    stderr_first_line_redacted,
};
use crate::doubao_chat::{doubao_cli, kill_child_process};

/// `--version` / `auth status` / `model list` 这类只读探测命令的上限。
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
/// 探测结果缓存 TTL（前端还有一层 60 秒内存缓存，两层都命中时不跑 CLI）。
const PROBE_CACHE_TTL: Duration = Duration::from_secs(60);
/// 登录窗口最短重复打开间隔；控制台关闭后由等待线程立即解除。
const LOGIN_REOPEN_GUARD: Duration = Duration::from_secs(30);
/// 2.36.2 的登录窗口常在 5 秒内退出（二维码无法交互显示），超过这个窗口就不算早退。
const LOGIN_EARLY_EXIT_WINDOW: Duration = Duration::from_secs(5);
/// Windows `CREATE_NEW_CONSOLE`：登录回退到直接 spawn 时仍要自己的控制台。
#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
/// 只读探测不弹窗。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 状态事件：跨 WebView 同步安装/登录状态（payload 不含 auth 原文）。
pub const DOUBAO_CLI_STATUS_EVENT: &str = "maltese-doubao-cli-status";
/// 登录控制台在 5 秒内非 0 退出时发给前端；前端据此立刻报错，不再空等 180 秒。
pub const DOUBAO_CLI_LOGIN_EXIT_EVENT: &str = "maltese-doubao-cli-login-exit";

/// 一次只读命令的完整结果：stdout/stderr 分开保留，退出码与超时单独记录。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct CapturedOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: Option<i32>,
    pub timed_out: bool,
}

impl CapturedOutput {
    pub(crate) fn combined(&self) -> String {
        format!("{}\n{}", self.stdout, self.stderr)
    }

    /// 兼容旧 `run_capture` 的可见文本：stdout 为空时才用 stderr。
    fn visible_text(&self) -> String {
        if self.stdout.trim().is_empty() {
            self.stderr.clone()
        } else {
            self.stdout.clone()
        }
    }
}

/// 豆包 CLI 的登录态。`Unknown` 不阻塞聊天，也不把用户误判成“未登录”。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DoubaoAuthState {
    LoggedIn,
    LoginRequired,
    EnterpriseRequired,
    AuthUnavailable,
    Unknown,
}

impl DoubaoAuthState {
    /// `EnterpriseRequired` / `AuthUnavailable` / `Unknown` 返回 None：
    /// UI 不能把“企业账号门槛/存储故障”显示成“未登录”。
    fn logged_in(self) -> Option<bool> {
        match self {
            Self::LoggedIn => Some(true),
            Self::LoginRequired => Some(false),
            Self::EnterpriseRequired | Self::AuthUnavailable | Self::Unknown => None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoubaoCliInfo {
    pub(crate) installed: bool,
    pub(crate) path: Option<String>,
    pub(crate) version: Option<String>,
    pub(crate) logged_in: Option<bool>,
    pub(crate) auth_state: DoubaoAuthState,
    /// 仅 `authUnavailable` 时给出：可复制的 icacls 修复命令（绝不由应用自动执行）。
    pub(crate) fix_command: Option<String>,
    pub(crate) message: String,
}

/// T-43（D5）：`doubao_cli_login` 的返回；`started=false` 表示登录窗口已经开着。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoubaoLoginStart {
    started: bool,
    message: String,
}

/// 登录早退事件：`code` 为 cmd/CLI 退出码，`elapsedMs` 为从启动到退出。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DoubaoLoginExit {
    code: Option<i32>,
    elapsed_ms: u64,
}

/// 脱敏诊断：只写日志，绝不进 `DoubaoCliInfo` 状态 payload。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthDiagnostics {
    event: &'static str,
    cli_version: Option<String>,
    auth_exit_code: Option<i32>,
    auth_error_token: String,
    launch_method: Option<&'static str>,
    probe_duration_ms: u64,
    login_dir_exists: bool,
    stderr_first_line_redacted: String,
}

fn log_diagnostics(diagnostics: &AuthDiagnostics) {
    if let Ok(line) = serde_json::to_string(diagnostics) {
        eprintln!("[doubao-auth] {line}");
    }
}

/// T-43：带 TTL 的探测缓存（独立结构，单测可直接验证 TTL/命中）。
#[derive(Default)]
struct TimedProbeCache {
    entry: Option<(Instant, DoubaoCliInfo)>,
}

impl TimedProbeCache {
    fn get(&self, ttl: Option<Duration>, now: Instant) -> Option<DoubaoCliInfo> {
        let (stored_at, info) = self.entry.as_ref()?;
        if let Some(ttl) = ttl {
            if now.saturating_duration_since(*stored_at) >= ttl {
                return None;
            }
        }
        Some(info.clone())
    }

    fn store(&mut self, info: DoubaoCliInfo, now: Instant) {
        self.entry = Some((now, info));
    }
}

/// T-43：登录窗口防重复启动；控制台关闭（等待线程返回）后立即解除。
#[derive(Default)]
struct LoginLaunchGuard {
    active: Option<(Instant, u64)>,
}

impl LoginLaunchGuard {
    fn may_start(&self, now: Instant) -> bool {
        match self.active {
            Some((started_at, _)) => {
                now.saturating_duration_since(started_at) >= LOGIN_REOPEN_GUARD
            }
            None => true,
        }
    }

    fn begin(&mut self, now: Instant, token: u64) -> bool {
        if !self.may_start(now) {
            return false;
        }
        self.active = Some((now, token));
        true
    }

    fn finish(&mut self, token: u64) {
        if self.active.map(|(_, value)| value) == Some(token) {
            self.active = None;
        }
    }
}

static PROBE_CACHE: OnceLock<Mutex<TimedProbeCache>> = OnceLock::new();
static PROBE_RUN_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static LOGIN_GUARD: OnceLock<Mutex<LoginLaunchGuard>> = OnceLock::new();
static LOGIN_SEQ: AtomicU64 = AtomicU64::new(0);

fn probe_cache_lock() -> &'static Mutex<TimedProbeCache> {
    PROBE_CACHE.get_or_init(|| Mutex::new(TimedProbeCache::default()))
}

fn probe_run_lock() -> &'static Mutex<()> {
    PROBE_RUN_LOCK.get_or_init(|| Mutex::new(()))
}

fn login_guard_lock() -> &'static Mutex<LoginLaunchGuard> {
    LOGIN_GUARD.get_or_init(|| Mutex::new(LoginLaunchGuard::default()))
}

fn cached_probe(ttl: Option<Duration>) -> Option<DoubaoCliInfo> {
    probe_cache_lock()
        .lock()
        .ok()
        .and_then(|cache| cache.get(ttl, Instant::now()))
}

fn store_probe(info: &DoubaoCliInfo) {
    if let Ok(mut cache) = probe_cache_lock().lock() {
        cache.store(info.clone(), Instant::now());
    }
}

/// T-43：探测 CLI 状态。
///
/// - 60 秒内命中 Rust 缓存直接返回（设置窗/聊天窗不会同时跑 CLI）；
/// - `force=true` 绕过缓存：复用已缓存的 path/version，只重跑 `auth status`；
/// - 成功/失败都只返回结构化字段，成功后 `emit` 给所有 WebView 同步。
#[tauri::command]
pub async fn doubao_cli_probe(
    app: AppHandle,
    force: Option<bool>,
) -> Result<DoubaoCliInfo, String> {
    let force = force.unwrap_or(false);
    if !force {
        if let Some(info) = cached_probe(Some(PROBE_CACHE_TTL)) {
            return Ok(info);
        }
    }
    let base = cached_probe(None);
    let result = tauri::async_runtime::spawn_blocking(move || run_probe(force, base))
        .await
        .map_err(|error| format!("豆包探测线程失败：{error}"))?;
    if let Ok(info) = &result {
        store_probe(info);
        let _ = app.emit(DOUBAO_CLI_STATUS_EVENT, info);
    }
    result
}

/// 串行执行一次真实探测；等锁期间可能已有别的窗口把缓存填好。
fn run_probe(force: bool, base: Option<DoubaoCliInfo>) -> Result<DoubaoCliInfo, String> {
    let _serial = probe_run_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !force {
        if let Some(info) = cached_probe(Some(PROBE_CACHE_TTL)) {
            return Ok(info);
        }
    }
    probe_cli(if force { base.as_ref() } else { None })
}

/// T-43（D5）：固定 `doubao login`（不经过 shell 拼接任何用户参数），
/// Windows 用 `cmd.exe /C "<cli>" login` + `CREATE_NEW_CONSOLE` 开真实控制台；
/// cmd 直接等待 CLI，退出码能原样传回；失败再回退直接 spawn；防重复弹窗。
#[tauri::command]
pub fn doubao_cli_login(app: AppHandle) -> Result<DoubaoLoginStart, String> {
    let cli = doubao_cli()?;
    let token = LOGIN_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    {
        let mut guard = login_guard_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !guard.begin(Instant::now(), token) {
            return Ok(DoubaoLoginStart {
                started: false,
                message:
                    "登录窗口已经打开：请在弹出的控制台里扫码，完成后会自动刷新登录状态。".into(),
            });
        }
    }
    let (child, launch_method) = spawn_login_console(&cli).map_err(|error| {
        // 启动失败要解除占位，允许用户立刻重试。
        if let Ok(mut guard) = login_guard_lock().lock() {
            guard.finish(token);
        }
        format!("无法打开豆包登录控制台：{error}")
    })?;
    log_login_launch(launch_method, &cli);
    // `login --help` 只读能力探测放到后台，不拖慢登录窗口；只记诊断。
    probe_login_capability(cli.clone());
    // 控制台关闭（进程退出）后立刻解除防重复标记；5 秒内非 0 退出时通知前端。
    thread::spawn(move || {
        let mut child = child;
        let started = Instant::now();
        let status = child.wait();
        let elapsed = started.elapsed();
        if let Ok(mut guard) = login_guard_lock().lock() {
            guard.finish(token);
        }
        if let Some(code) = status.ok().and_then(|status| status.code()) {
            if let Some(early_code) = early_login_exit_code(elapsed, code) {
                let _ = app.emit(
                    DOUBAO_CLI_LOGIN_EXIT_EVENT,
                    DoubaoLoginExit {
                        code: Some(early_code),
                        elapsed_ms: elapsed.as_millis() as u64,
                    },
                );
            }
        }
    });
    Ok(DoubaoLoginStart {
        started: true,
        message: "已打开登录控制台：请扫码完成登录。".into(),
    })
}

/// 只有“5 秒内且非 0 退出”才算 2.36.2 的二维码早退；正常扫码后退出不提示。
pub(crate) fn early_login_exit_code(elapsed: Duration, code: i32) -> Option<i32> {
    (elapsed <= LOGIN_EARLY_EXIT_WINDOW && code != 0).then_some(code)
}

/// 登录启动路径必须来自已解析的候选，且不能把 cmd 元字符带进命令行。
fn is_safe_cli_path(cli: &Path) -> bool {
    let Some(text) = cli.to_str() else {
        return false;
    };
    !text.is_empty()
        && !text
            .chars()
            .any(|ch| matches!(ch, '"' | '%' | '\r' | '\n' | '&' | '>' | '<' | '|' | '^'))
}

/// 经 `%SystemRoot%\System32\cmd.exe /C ""<cli>" login"` 打开真实控制台。
/// 不用 `start`：cmd 直接等 CLI，外层 cmd.exe 的退出码就是 CLI 的退出码。
/// 新控制台由 `CREATE_NEW_CONSOLE` 分配，命令行只含固定 `login`，不接管道。
#[cfg(windows)]
fn spawn_via_cmd_console(cli: &Path) -> io::Result<Child> {
    use std::os::windows::process::CommandExt;

    let Some(cli_text) = cli.to_str() else {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "CLI 路径不是 UTF-8"));
    };
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let cmd = system_root.join("System32").join("cmd.exe");
    if !cmd.is_file() {
        return Err(io::Error::new(io::ErrorKind::NotFound, "cmd.exe 不存在"));
    }
    let mut command = Command::new(cmd);
    // cmd /C 的首尾引号规则：`""<cli>" login"` 会留下 `"<cli>" login`。
    // raw_arg 避免 Rust 再给整段参数加一层引号，路径中的空格仍被内层双引号保护。
    command.raw_arg(format!("/C \"\"{}\" login\"", cli_text));
    command.creation_flags(CREATE_NEW_CONSOLE);
    command.spawn()
}

fn spawn_login_console(cli: &Path) -> io::Result<(Child, &'static str)> {
    #[cfg(windows)]
    if is_safe_cli_path(cli) {
        match spawn_via_cmd_console(cli) {
            Ok(child) => return Ok((child, "cmd-console")),
            Err(error) => {
                eprintln!("[doubao-auth] cmd-console 失败，回退直接 spawn：{error}");
            }
        }
    } else {
        eprintln!("[doubao-auth] CLI 路径含 cmd 元字符，回退直接 spawn");
    }
    let mut command = Command::new(cli);
    // 参数固定为 `login`；不接管道、不重定向 stdio，二维码要留在新控制台里给用户扫。
    command.arg("login");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NEW_CONSOLE);
    }
    command.spawn().map(|child| (child, "console-direct"))
}

/// 仅供单测：走生产登录启动路径，验证 cmd 控制台是否真实透传子进程退出码。
#[cfg(test)]
pub(crate) fn spawn_login_console_for_test(cli: &Path) -> io::Result<(Child, &'static str)> {
    spawn_login_console(cli)
}

fn log_login_launch(launch_method: &'static str, cli: &Path) {
    let payload = serde_json::json!({
        "event": "login-launch",
        "launchMethod": launch_method,
        "cliName": cli.file_name().and_then(|name| name.to_str()).unwrap_or(""),
    });
    eprintln!("[doubao-auth] {payload}");
}

/// `doubao login --help` 只读探测 `--qr=png` 能力，记录到诊断日志，不影响本次登录。
fn probe_login_capability(cli: PathBuf) {
    thread::spawn(move || {
        let started = Instant::now();
        let Ok(outcome) =
            run_capture_outcome_with_timeout(&cli, &["login", "--help"], Duration::from_secs(8))
        else {
            return;
        };
        let lower = outcome.combined().to_ascii_lowercase();
        let qr_png = lower.contains("--qr") && lower.contains("png");
        let payload = serde_json::json!({
            "event": "login-capability",
            "qrPngSupported": qr_png,
            "suggestedLaunchMethod": if qr_png { Some("qr-png") } else { None::<&str> },
            "probeDurationMs": started.elapsed().as_millis() as u64,
            "stderrFirstLineRedacted": stderr_first_line_redacted(&outcome),
        });
        eprintln!("[doubao-auth] {payload}");
    });
}

fn missing_cli_info() -> DoubaoCliInfo {
    DoubaoCliInfo {
        installed: false,
        path: None,
        version: None,
        logged_in: None,
        auth_state: DoubaoAuthState::Unknown,
        fix_command: None,
        message: "没找到豆包 CLI。先 `npm install -g @bytedance/doubao-cli`，再 `doubao login`。"
            .into(),
    }
}

fn probe_cli(reuse: Option<&DoubaoCliInfo>) -> Result<DoubaoCliInfo, String> {
    probe_cli_with(doubao_cli().ok(), reuse)
}

/// 把“解析 CLI”和“探测 CLI”拆开，便于单测无 CLI 的 fallback。
fn probe_cli_with(
    cli: Option<PathBuf>,
    reuse: Option<&DoubaoCliInfo>,
) -> Result<DoubaoCliInfo, String> {
    match cli {
        Some(cli) => probe_cli_at(&cli, reuse),
        None => Ok(missing_cli_info()),
    }
}

fn probe_cli_at(cli: &Path, reuse: Option<&DoubaoCliInfo>) -> Result<DoubaoCliInfo, String> {
    let path = redact_user_path(&cli.display().to_string());
    let started = Instant::now();
    let version = reusable_probe_version(reuse, &path).or_else(|| {
        let version_output = run_capture(cli, &["--version"]).unwrap_or_default();
        parse_cli_version(&version_output)
    });
    let auth = run_capture_outcome(cli, &["auth", "status"]).unwrap_or_default();
    let auth_state = classify_auth(&auth);
    let logged_in = auth_state.logged_in();
    let login_dir_exists = login_dir_exists();
    log_diagnostics(&AuthDiagnostics {
        event: "probe",
        cli_version: version.clone(),
        auth_exit_code: auth.code,
        auth_error_token: auth_error_token(&auth),
        launch_method: None,
        probe_duration_ms: started.elapsed().as_millis() as u64,
        login_dir_exists,
        stderr_first_line_redacted: stderr_first_line_redacted(&auth),
    });
    let message = cli_message(version.as_deref(), auth_state);
    let fix_command = (auth_state == DoubaoAuthState::AuthUnavailable).then(login_fix_command);
    Ok(DoubaoCliInfo {
        installed: true,
        path: Some(path),
        version,
        logged_in,
        auth_state,
        fix_command,
        message,
    })
}

/// `force` 探测只重跑 auth：同一条 CLI 路径的版本号直接复用缓存。
fn reusable_probe_version(reuse: Option<&DoubaoCliInfo>, path: &str) -> Option<String> {
    reuse
        .filter(|info| info.installed && info.path.as_deref() == Some(path))
        .and_then(|info| info.version.clone())
}

fn parse_cli_version(output: &str) -> Option<String> {
    output
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().trim_start_matches("doubao").trim().to_string())
        .filter(|value| !value.is_empty())
}

/// 判定顺序（先文本、后退出码兜底）：登录成功 → 企业账号 → 存储不可用 → 未登录 → 未知。
fn classify_auth(outcome: &CapturedOutput) -> DoubaoAuthState {
    let combined = outcome.combined();
    let lower = combined.to_ascii_lowercase();
    if outcome.code == Some(0) && (combined.contains("登录成功") || combined.contains("已通过验证"))
    {
        return DoubaoAuthState::LoggedIn;
    }
    if lower.contains("enterprise_required")
        || combined.contains("企业账号")
        || combined.contains("团队账号")
    {
        return DoubaoAuthState::EnterpriseRequired;
    }
    if lower.contains("auth_unavailable")
        || combined.contains("安全存储")
        || combined.contains("无法访问登录数据")
    {
        return DoubaoAuthState::AuthUnavailable;
    }
    if lower.contains("login_required")
        || combined.contains("未登录")
        || combined.contains("请先登录")
        || outcome.code == Some(4)
    {
        return DoubaoAuthState::LoginRequired;
    }
    DoubaoAuthState::Unknown
}

fn cli_message(version: Option<&str>, auth_state: DoubaoAuthState) -> String {
    let Some(version) = version else {
        return "找到了豆包 CLI，但读不到版本号。".to_string();
    };
    match auth_state {
        DoubaoAuthState::LoggedIn => format!("豆包 CLI {version}，已登录。"),
        DoubaoAuthState::LoginRequired => {
            format!("豆包 CLI {version}：未登录，先跑 `doubao login`。")
        }
        DoubaoAuthState::EnterpriseRequired => {
            format!("豆包 CLI {version}：需要企业/团队账号。")
        }
        DoubaoAuthState::AuthUnavailable => {
            format!("豆包 CLI {version}：登录数据目录不可用。")
        }
        DoubaoAuthState::Unknown => format!("豆包 CLI {version}：登录状态未知。"),
    }
}

// ---------------------------------------------------------------------------
// 只读命令捕获
// ---------------------------------------------------------------------------

/// 单路输出上限：异常 CLI 可能刷大量日志，截断到 256 KB 足够诊断。
const MAX_CAPTURE_BYTES: usize = 256 * 1024;

/// 完整结果版捕获：stdout/stderr 分开、保留退出码与超时标记。
pub(crate) fn run_capture_outcome(cli: &Path, args: &[&str]) -> Result<CapturedOutput, String> {
    run_capture_outcome_with_timeout(cli, args, PROBE_TIMEOUT)
}

/// 兼容旧调用：超时仍返回错误，可见文本沿用“stdout 为空才用 stderr”。
pub(crate) fn run_capture(cli: &Path, args: &[&str]) -> Result<String, String> {
    let outcome = run_capture_outcome(cli, args)?;
    if outcome.timed_out {
        return Err("豆包 CLI 探测超时。".into());
    }
    Ok(outcome.visible_text())
}

/// 跑一条只读命令：stdin 置空、带超时、stdout 与 stderr 分别由独立线程读取。
///
/// 必须双线程：Windows 匿名管道缓冲只有约 4 KB，单线程先读 stdout 至 EOF 时，
/// 子进程写满 stderr 会阻塞，读取线程又等 stdout 关闭，形成死锁直到超时被杀。
/// 两路都按字节读取后统一 `from_utf8_lossy` 解码，中文 Windows 的 GBK 报错也不会
/// 让整次探测以 `InvalidData` 失败并丢掉内容。
fn run_capture_outcome_with_timeout(
    cli: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<CapturedOutput, String> {
    let mut command = Command::new(cli);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动豆包 CLI：{error}"))?;
    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (tx, rx) = mpsc::channel::<(bool, Vec<u8>)>();
    if let Some(mut pipe) = stdout {
        let tx = tx.clone();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            truncate_bytes(&mut bytes, MAX_CAPTURE_BYTES);
            let _ = tx.send((true, bytes));
        });
    }
    if let Some(mut pipe) = stderr {
        let tx = tx.clone();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            truncate_bytes(&mut bytes, MAX_CAPTURE_BYTES);
            let _ = tx.send((false, bytes));
        });
    }
    drop(tx);

    let started = Instant::now();
    let mut timed_out = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < timeout => {
                thread::sleep(Duration::from_millis(40));
            }
            Ok(None) => {
                kill_child_process(&mut child, pid);
                timed_out = true;
                break;
            }
            Err(error) => return Err(format!("等待豆包 CLI 失败：{error}")),
        }
    }
    let status = child.wait().ok();
    let code = if timed_out {
        None
    } else {
        status.and_then(|status| status.code())
    };

    // 两条线程各自在读到 EOF 后送出结果；进程退出后再等两路，最多 2 秒。
    let mut out = Vec::new();
    let mut err = Vec::new();
    let collect_deadline = Instant::now() + Duration::from_secs(2);
    for _ in 0..2 {
        let remaining = collect_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match rx.recv_timeout(remaining) {
            Ok((true, bytes)) => out = bytes,
            Ok((false, bytes)) => err = bytes,
            Err(_) => break,
        }
    }
    Ok(CapturedOutput {
        stdout: decode_capture(&out),
        stderr: decode_capture(&err),
        code,
        timed_out,
    })
}

fn truncate_bytes(bytes: &mut Vec<u8>, limit: usize) {
    if bytes.len() > limit {
        bytes.truncate(limit);
    }
}

/// 非 UTF-8（例如 GBK）字节按替换字符解码，不丢整段输出。
fn decode_capture(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_info() -> DoubaoCliInfo {
        DoubaoCliInfo {
            installed: true,
            path: Some("C:\\doubao.exe".into()),
            version: Some("2.38.4".into()),
            logged_in: Some(true),
            auth_state: DoubaoAuthState::LoggedIn,
            fix_command: None,
            message: "豆包 CLI 2.38.4，已登录。".into(),
        }
    }

    fn outcome(stdout: &str, stderr: &str, code: Option<i32>) -> CapturedOutput {
        CapturedOutput {
            stdout: stdout.into(),
            stderr: stderr.into(),
            code,
            timed_out: false,
        }
    }

    #[test]
    fn probe_cache_respects_ttl_and_force_reads_stale_snapshot() {
        let mut cache = TimedProbeCache::default();
        let now = Instant::now();
        cache.store(sample_info(), now);
        assert!(cache.get(Some(PROBE_CACHE_TTL), now + Duration::from_secs(30)).is_some());
        assert!(cache.get(Some(PROBE_CACHE_TTL), now + Duration::from_secs(61)).is_none());
        // force 用 None 读取旧快照，只复用 path/version，不拿旧登录状态。
        assert_eq!(
            cache
                .get(None, now + Duration::from_secs(120))
                .and_then(|info| info.version),
            Some("2.38.4".to_string())
        );
    }

    #[test]
    fn login_guard_blocks_double_launch_until_console_closes() {
        let mut guard = LoginLaunchGuard::default();
        let now = Instant::now();
        assert!(guard.begin(now, 1));
        assert!(!guard.begin(now + Duration::from_secs(5), 2));
        assert!(!guard.begin(now + Duration::from_secs(LOGIN_REOPEN_GUARD.as_secs() - 1), 3));
        guard.finish(1);
        assert!(guard.begin(now + Duration::from_secs(10), 4));
        // 旧 token 不能误清新登录。
        guard.finish(1);
        assert!(!guard.may_start(now + Duration::from_secs(12)));
    }

    #[test]
    fn missing_cli_info_is_not_installed_and_has_no_path() {
        let info = missing_cli_info();
        assert!(!info.installed);
        assert!(info.path.is_none());
        assert!(info.logged_in.is_none());
        assert_eq!(info.auth_state, DoubaoAuthState::Unknown);
        assert!(info.message.contains("npm install -g @bytedance/doubao-cli"));
        // probe_cli 在没有解析到 CLI 时也走同一条 fallback，而不是报错。
        let probed = probe_cli_with(None, None).expect("missing cli must not error");
        assert!(!probed.installed);
        assert!(probed.path.is_none());
    }

    #[test]
    fn classifies_auth_states_in_priority_order() {
        assert_eq!(
            classify_auth(&outcome("登录成功，账号已通过验证", "", Some(0))),
            DoubaoAuthState::LoggedIn
        );
        assert_eq!(
            classify_auth(&outcome("已通过验证", "", Some(0))),
            DoubaoAuthState::LoggedIn
        );
        assert_eq!(
            classify_auth(&outcome("enterprise_required: 企业账号登录后重试", "", Some(4))),
            DoubaoAuthState::EnterpriseRequired
        );
        assert_eq!(
            classify_auth(&outcome("团队账号未开通", "", Some(4))),
            DoubaoAuthState::EnterpriseRequired
        );
        assert_eq!(
            classify_auth(&outcome("auth_unavailable: 安全存储不可用", "", Some(1))),
            DoubaoAuthState::AuthUnavailable
        );
        assert_eq!(
            classify_auth(&outcome("无法访问登录数据", "", None)),
            DoubaoAuthState::AuthUnavailable
        );
        assert_eq!(
            classify_auth(&outcome("login_required: 未登录", "", Some(4))),
            DoubaoAuthState::LoginRequired
        );
        assert_eq!(
            classify_auth(&outcome("请先登录", "", Some(0))),
            DoubaoAuthState::LoginRequired
        );
        assert_eq!(
            classify_auth(&outcome("", "未登录，请先执行 doubao login", None)),
            DoubaoAuthState::LoginRequired
        );
        // 只有退出码 4、没有任何文本：仍按未登录处理（旧版 CLI 的常见组合）。
        assert_eq!(
            classify_auth(&outcome("", "", Some(4))),
            DoubaoAuthState::LoginRequired
        );
    }

    #[test]
    fn timeout_empty_and_garbage_are_unknown_not_login_required() {
        let mut timed_out = outcome("", "", None);
        timed_out.timed_out = true;
        assert_eq!(classify_auth(&timed_out), DoubaoAuthState::Unknown);
        assert_eq!(classify_auth(&outcome("", "", None)), DoubaoAuthState::Unknown);
        assert_eq!(classify_auth(&outcome("���", "", Some(0))), DoubaoAuthState::Unknown);
        assert_eq!(
            classify_auth(&outcome("some other cli error", "", Some(1))),
            DoubaoAuthState::Unknown
        );
    }

    #[test]
    fn enterprise_and_storage_do_not_report_logged_out() {
        assert_eq!(DoubaoAuthState::LoggedIn.logged_in(), Some(true));
        assert_eq!(DoubaoAuthState::LoginRequired.logged_in(), Some(false));
        assert_eq!(DoubaoAuthState::EnterpriseRequired.logged_in(), None);
        assert_eq!(DoubaoAuthState::AuthUnavailable.logged_in(), None);
        assert_eq!(DoubaoAuthState::Unknown.logged_in(), None);
    }

    #[test]
    fn probe_version_parsing_is_localized_safe() {
        assert_eq!(parse_cli_version("doubao 2.38.4\n").as_deref(), Some("2.38.4"));
        assert_eq!(parse_cli_version("\n  doubao 2.39.2  \n").as_deref(), Some("2.39.2"));
        assert_eq!(parse_cli_version(""), None);
    }

    #[test]
    fn forced_probe_reuses_version_only_for_same_cli_path() {
        let base = sample_info();
        assert_eq!(
            reusable_probe_version(Some(&base), "C:\\doubao.exe").as_deref(),
            Some("2.38.4")
        );
        assert_eq!(
            reusable_probe_version(Some(&base), "C:\\other\\doubao.exe"),
            None
        );
        assert_eq!(reusable_probe_version(None, "C:\\doubao.exe"), None);
        let mut missing = base;
        missing.installed = false;
        assert_eq!(reusable_probe_version(Some(&missing), "C:\\doubao.exe"), None);
    }

    #[test]
    fn cli_info_payload_never_carries_raw_auth_output_or_diagnostics() {
        let json = serde_json::to_value(sample_info()).expect("serialize cli info");
        let object = json.as_object().expect("object");
        assert_eq!(object.len(), 7);
        assert_eq!(object.get("authState").and_then(|value| value.as_str()), Some("loggedIn"));
        assert_eq!(object.get("fixCommand").unwrap(), &serde_json::Value::Null);
        for forbidden in [
            "auth",
            "token",
            "userId",
            "deviceId",
            "raw",
            "cliVersion",
            "authExitCode",
            "authErrorToken",
            "launchMethod",
            "probeDurationMs",
            "loginDirExists",
            "stderrFirstLineRedacted",
        ] {
            assert!(!object.contains_key(forbidden), "payload leaked {forbidden}");
        }
        assert!(!json.to_string().contains("auth status"));
    }

    #[test]
    fn launch_path_validation_rejects_cmd_metacharacters() {
        assert!(is_safe_cli_path(Path::new(r"C:\Program Files\doubao.exe")));
        for bad in [
            "C:\\bad\\quo\\\"te.exe",
            "C:\\bad\\per%cent.exe",
            "C:\\bad\\new\nline.exe",
            "C:\\bad\\amp&ersand.exe",
            "C:\\bad\\pipe|.exe",
            "C:\\bad\\redir>.exe",
            "C:\\bad\\redir<.exe",
        ] {
            assert!(!is_safe_cli_path(Path::new(bad)), "must reject {bad:?}");
        }
        assert!(!is_safe_cli_path(Path::new("")));
    }

    #[test]
    fn early_login_exit_only_for_nonzero_within_window() {
        assert_eq!(early_login_exit_code(Duration::from_secs(1), 4), Some(4));
        assert_eq!(early_login_exit_code(Duration::from_secs(5), 4), Some(4));
        assert_eq!(early_login_exit_code(Duration::from_secs(6), 4), None);
        assert_eq!(early_login_exit_code(Duration::from_secs(1), 0), None);
    }

    #[test]
    fn capture_decodes_non_utf8_bytes_instead_of_failing() {
        // GBK/ANSI 报错字节在旧实现里会让 read_to_string 直接 InvalidData。
        let bytes = [0xFF, 0xFE, b'o', b'k', 0x80];
        let text = decode_capture(&bytes);
        assert!(text.contains('\u{FFFD}'));
        assert!(text.contains("ok"));
    }

    #[test]
    fn capture_output_is_capped_per_stream() {
        let mut bytes = vec![b'x'; MAX_CAPTURE_BYTES + 4096];
        truncate_bytes(&mut bytes, MAX_CAPTURE_BYTES);
        assert_eq!(bytes.len(), MAX_CAPTURE_BYTES);
        let mut small = vec![b'x'; 10];
        truncate_bytes(&mut small, MAX_CAPTURE_BYTES);
        assert_eq!(small.len(), 10);
    }

    #[test]
    fn run_capture_outcome_keeps_exit_code_and_both_streams() {
        let cmd = Path::new(r"C:\Windows\System32\cmd.exe");
        if !cmd.is_file() {
            return;
        }
        let output = run_capture_outcome(cmd, &["/C", "echo OUT & echo ERR 1>&2 & exit 4"])
            .expect("capture outcome");
        assert_eq!(output.code, Some(4));
        assert!(!output.timed_out);
        assert!(output.stdout.contains("OUT"));
        assert!(output.stderr.contains("ERR"));
    }

    #[test]
    fn run_capture_drains_stdout_and_stderr_concurrently() {
        // 子进程先把约 90 KB 写进 stderr，再写 stdout：单线程「先读 stdout 至
        // EOF」的旧实现会卡在 Windows 约 4 KB 的匿名管道缓冲上，20 秒超时被杀；
        // 双线程实现应当很快返回，且 stdout 内容完整。
        let cmd = Path::new(r"C:\Windows\System32\cmd.exe");
        if !cmd.is_file() {
            return;
        }
        let script = "for /L %i in (1,1,5000) do @echo XXXXXXXXXXXXXXXX 1>&2 & echo DONE";
        let started = Instant::now();
        let output = run_capture(cmd, &["/C", script]).expect("capture");
        assert!(output.contains("DONE"), "output={output:?}");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "capture took {:?}",
            started.elapsed()
        );
    }
}
