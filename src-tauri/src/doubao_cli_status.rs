//! 豆包 CLI 的安装/登录状态探测与登录控制台。
//!
//! T-43（D5）：本模块只负责“CLI 在哪、装没装、登没登录、怎么弹登录窗口”，
//! 不承载聊天 ACP 主链路；`doubao_chat.rs` 只保留聊天调用与进程管理。
//!
//! 安全边界：
//! - 安装只给固定 npm 包名，绝不自动执行 npm/shell；
//! - 登录只对已解析到的本地 CLI 执行固定 `login` 子命令，不接管道、不转发凭据；
//! - 返回给前端的只有 installed/path/version/loggedIn/message，不含 auth 原文。

use serde::Serialize;
use std::{
    io::Read,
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

use crate::doubao_chat::{doubao_cli, kill_child_tree};

/// `--version` / `auth status` / `model list` 这类只读探测命令的上限。
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
/// 探测结果缓存 TTL（前端还有一层 60 秒内存缓存，两层都命中时不跑 CLI）。
const PROBE_CACHE_TTL: Duration = Duration::from_secs(60);
/// 登录窗口最短重复打开间隔；控制台关闭后由等待线程立即解除。
const LOGIN_REOPEN_GUARD: Duration = Duration::from_secs(30);
/// Windows `CREATE_NEW_CONSOLE`：`doubao login` 必须在自己的控制台里显示二维码。
#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoubaoCliInfo {
    pub(crate) installed: bool,
    pub(crate) path: Option<String>,
    pub(crate) version: Option<String>,
    pub(crate) logged_in: Option<bool>,
    pub(crate) message: String,
}

/// T-43（D5）：`doubao_cli_login` 的返回；`started=false` 表示登录窗口已经开着。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoubaoLoginStart {
    started: bool,
    message: String,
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
/// Rust → 前端的状态事件：跨 WebView 同步安装/登录状态（payload 不含 auth 原文）。
pub const DOUBAO_CLI_STATUS_EVENT: &str = "maltese-doubao-cli-status";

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
/// - `force=true` 绕过缓存：复用已缓存的 path/version，只重跑 `auth status`，
///   把登录轮询从「两命令 40 秒」降到「一命令 20 秒」；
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

/// T-43（D5）：固定 `doubao login`（不经过 shell、不拼接任何参数），
/// Windows 用 `CREATE_NEW_CONSOLE` 在新控制台显示二维码；防重复弹窗。
#[tauri::command]
pub fn doubao_cli_login() -> Result<DoubaoLoginStart, String> {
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
    let child = spawn_login_console(&cli).map_err(|error| {
        // 启动失败要解除占位，允许用户立刻重试。
        if let Ok(mut guard) = login_guard_lock().lock() {
            guard.finish(token);
        }
        format!("无法打开豆包登录控制台：{error}")
    })?;
    // 控制台关闭（进程退出）后立刻解除防重复标记，按钮恢复可用。
    thread::spawn(move || {
        let mut child = child;
        let _ = child.wait();
        if let Ok(mut guard) = login_guard_lock().lock() {
            guard.finish(token);
        }
    });
    Ok(DoubaoLoginStart {
        started: true,
        message: "已打开登录控制台：请扫码完成登录。".into(),
    })
}

fn spawn_login_console(cli: &Path) -> std::io::Result<Child> {
    let mut command = Command::new(cli);
    // 参数固定为 `login`；不接管道、不重定向 stdio，二维码要留在新控制台里给用户扫。
    command.arg("login");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NEW_CONSOLE);
    }
    command.spawn()
}

fn missing_cli_info() -> DoubaoCliInfo {
    DoubaoCliInfo {
        installed: false,
        path: None,
        version: None,
        logged_in: None,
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
    let path = cli.display().to_string();
    let version = reusable_probe_version(reuse, &path).or_else(|| {
        let version_output = run_capture(cli, &["--version"]).unwrap_or_default();
        parse_cli_version(&version_output)
    });
    let auth_output = run_capture(cli, &["auth", "status"]).unwrap_or_default();
    let logged_in = login_state_from_auth(&auth_output);
    let message = cli_message(version.as_deref(), logged_in);
    Ok(DoubaoCliInfo {
        installed: true,
        path: Some(path),
        version,
        logged_in,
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

/// 空输出 = 登录状态未知（None）；本地化字符串判断失败也只落到未知，不误报未登录。
fn login_state_from_auth(output: &str) -> Option<bool> {
    if output.trim().is_empty() {
        None
    } else {
        Some(output.contains("登录成功") || output.contains("已通过验证"))
    }
}

fn cli_message(version: Option<&str>, logged_in: Option<bool>) -> String {
    match (version, logged_in) {
        (Some(version), Some(true)) => format!("豆包 CLI {version}，已登录。"),
        (Some(version), Some(false)) => {
            format!("豆包 CLI {version}，但还没登录：先跑 `doubao login`。")
        }
        (Some(version), None) => format!("豆包 CLI {version}，登录状态未知。"),
        _ => "找到了豆包 CLI，但读不到版本号。".to_string(),
    }
}

/// 单路输出上限：异常 CLI 可能刷大量日志，截断到 256 KB 足够诊断。
const MAX_CAPTURE_BYTES: usize = 256 * 1024;

/// 跑一条只读命令：stdin 置空、带超时、stdout 与 stderr 分别由独立线程读取。
///
/// 必须双线程：Windows 匿名管道缓冲只有约 4 KB，单线程先读 stdout 至 EOF 时，
/// 子进程写满 stderr 会阻塞，读取线程又等 stdout 关闭，形成死锁直到 20 秒超时
/// 被杀。两路都按字节读取后统一 `from_utf8_lossy` 解码，中文 Windows 的 GBK
/// 报错也不会让整次探测以 `InvalidData` 失败并丢掉内容。
pub(crate) fn run_capture(cli: &Path, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new(cli);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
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
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < PROBE_TIMEOUT => {
                thread::sleep(Duration::from_millis(40));
            }
            Ok(None) => {
                kill_child_tree(&mut child, pid);
                return Err("豆包 CLI 探测超时。".into());
            }
            Err(error) => return Err(format!("等待豆包 CLI 失败：{error}")),
        }
    }
    let _ = child.wait();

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
    let out = decode_capture(&out);
    let err = decode_capture(&err);
    if out.trim().is_empty() {
        Ok(err)
    } else {
        Ok(out)
    }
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
            message: "豆包 CLI 2.38.4，已登录。".into(),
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
        assert!(info.message.contains("npm install -g @bytedance/doubao-cli"));
        // probe_cli 在没有解析到 CLI 时也走同一条 fallback，而不是报错。
        let probed = probe_cli_with(None, None).expect("missing cli must not error");
        assert!(!probed.installed);
        assert!(probed.path.is_none());
    }

    #[test]
    fn probe_version_parsing_and_auth_detection_are_localized_safe() {
        assert_eq!(parse_cli_version("doubao 2.38.4\n").as_deref(), Some("2.38.4"));
        assert_eq!(parse_cli_version("\n  doubao 2.39.2  \n").as_deref(), Some("2.39.2"));
        assert_eq!(parse_cli_version(""), None);
        assert_eq!(login_state_from_auth(""), None);
        assert_eq!(login_state_from_auth("   \n"), None);
        assert_eq!(login_state_from_auth("登录成功"), Some(true));
        assert_eq!(login_state_from_auth("已通过验证"), Some(true));
        assert_eq!(login_state_from_auth("未登录，请先执行 doubao login"), Some(false));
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
    fn cli_info_payload_never_carries_raw_auth_output() {
        let json = serde_json::to_value(sample_info()).expect("serialize cli info");
        let object = json.as_object().expect("object");
        assert_eq!(object.len(), 5);
        for forbidden in ["auth", "token", "userId", "deviceId", "raw"] {
            assert!(!object.contains_key(forbidden), "payload leaked {forbidden}");
        }
        assert!(!json.to_string().contains("auth status"));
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
