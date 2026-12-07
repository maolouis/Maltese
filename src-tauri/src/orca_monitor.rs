//! T-15-S1：Orca 只读监控后端（审批待办 + Orca 外部用量）。
//!
//! 1) 审批：主路径只读 `%APPDATA%\orca\bot-items.sqlite` 的 `items` 表，只取
//!    `status = 'needs_you'` 且未到 `snoozed_until` 的条目；库缺失 / 被锁 / schema 漂移时
//!    降级到 `orca bot item list --bot <name> --status needs_you --json`。
//! 2) 用量：只读解析 `orca-codex-usage.json` / `orca-claude-usage.json`（schemaVersion 7），
//!    按文件签名（mtime + 长度）与 `scanState.lastScanCompletedAt` 做变化检测缓存。
//!
//! 红线：
//! - 绝不写 Orca 数据库（`mode=ro` + `PRAGMA query_only`，不 vacuum、不迁移）；
//! - 绝不调用 `approve` / `deny`，绝不新增网络请求；
//! - 不把 `description`、聊天正文带进返回结构；桌面气泡只用数量；
//! - Orca 用量只作“Orca 视图”，不并入本地 `usage.jsonl`。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub const ORCA_DIR: &str = "orca";
pub const ITEMS_DB: &str = "bot-items.sqlite";
pub const CODEX_USAGE_FILE: &str = "orca-codex-usage.json";
pub const CLAUDE_USAGE_FILE: &str = "orca-claude-usage.json";
pub const USAGE_SCHEMA_VERSION: u64 = 7;

/// 审批快照状态：只读 SQLite 成功。
pub const MODE_SQLITE: &str = "sqlite";
/// 审批快照状态：SQLite 不可用，已降级到 Orca CLI。
pub const MODE_CLI_FALLBACK: &str = "cli_fallback";
/// 审批快照状态：Orca 在，但库和 CLI 都读不到。
pub const MODE_ORCA_UNAVAILABLE: &str = "orca_unavailable";
/// 审批快照状态：本机没检测到 Orca。
pub const MODE_NOT_INSTALLED: &str = "not_installed";

pub const STATUS_OK: &str = "ok";
pub const STATUS_EMPTY: &str = "empty";
pub const STATUS_MISSING: &str = "missing";
pub const STATUS_IO_ERROR: &str = "io_error";
pub const STATUS_PARSE_ERROR: &str = "parse_error";
pub const STATUS_UNSUPPORTED_SCHEMA: &str = "unsupported_schema";

/// 只读前必须校验的 `items` 列（见 docs/research-t15-orca-monitor.md §2.2）。
pub const REQUIRED_ITEM_COLUMNS: [&str; 10] = [
    "uid",
    "number",
    "owner_bot_id",
    "chat_id",
    "title",
    "status",
    "version",
    "last_event_id",
    "last_activity_at",
    "snoozed_until",
];

const APPROVAL_PRIVACY_NOTE: &str = "只读 Orca needs_you 待办；不含 description 与聊天正文";
const DESKTOP_PRIVACY_NOTE: &str = "仅数量；不展示项目标题与正文";
const SCOPE_NOTE: &str =
    "仅 Orca 视图（Codex/Claude），不与 Maltese 本地 usage.jsonl 相加；两者可能重叠";
const BOT_NAME_TTL_MS: u64 = 10 * 60 * 1000;
const CLI_BOT_LIST_TTL_MS: u64 = 10 * 60 * 1000;
const CLI_ITEM_TTL_MS: u64 = 60 * 1000;
const CLI_TOTAL_BUDGET_MS: u64 = 8_000;
const APPROVAL_SNAPSHOT_TTL_MS: u64 = 5_000;
const APPROVAL_MAX_ITEMS: usize = 200;
const CLI_MAX_BOTS: usize = 64;
const USAGE_RECENT_DAYS: usize = 14;

fn cli_call_timeout() -> Duration {
    Duration::from_secs(3)
}

/// 当前墙钟毫秒。Orca 的 `last_activity_at` / `snoozed_until` 都是毫秒。
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

/// 容错：Orca 历史上混用过秒与毫秒，小于 1e11 的按秒处理。
pub fn to_epoch_ms(value: i64) -> i64 {
    if value <= 0 {
        return value;
    }
    if value < 100_000_000_000 {
        value.saturating_mul(1000)
    } else {
        value
    }
}

pub fn is_snoozed_until(value: Option<i64>, now_ms: i64) -> bool {
    match value {
        Some(raw) if raw > 0 => to_epoch_ms(raw) > now_ms,
        _ => false,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OrcaPaths {
    pub app_dir: PathBuf,
}

impl OrcaPaths {
    pub fn from_appdata(appdata: Option<&Path>) -> Option<Self> {
        appdata.map(|root| Self {
            app_dir: root.join(ORCA_DIR),
        })
    }

    pub fn detect() -> Option<Self> {
        let appdata = std::env::var_os("APPDATA").map(PathBuf::from);
        Self::from_appdata(appdata.as_deref())
    }

    pub fn exists(&self) -> bool {
        self.app_dir.is_dir()
    }

    pub fn items_db(&self) -> PathBuf {
        self.app_dir.join(ITEMS_DB)
    }

    pub fn codex_usage(&self) -> PathBuf {
        self.app_dir.join(CODEX_USAGE_FILE)
    }

    pub fn claude_usage(&self) -> PathBuf {
        self.app_dir.join(CLAUDE_USAGE_FILE)
    }
}

// ---------------------------------------------------------------------------
// 审批（needs_you）
// ---------------------------------------------------------------------------

/// 一条需要老板确认的 Orca 待办。刻意不包含 `description` / 聊天正文。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaApprovalItem {
    pub uid: String,
    pub number: i64,
    pub owner_bot_id: String,
    pub bot_name: String,
    pub chat_id: String,
    pub title: String,
    pub status: String,
    pub version: i64,
    /// 统一成 `e<id>` 字符串：SQLite 里是整数，CLI 里是 `e455`。
    pub last_event_id: String,
    pub last_activity_at: i64,
    pub snoozed_until: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaApprovalsSnapshot {
    pub mode: String,
    pub count: u64,
    pub items: Vec<OrcaApprovalItem>,
    /// false 表示 CLI 兜底按预算只扫了一部分 bot。
    pub complete: bool,
    pub pending_bots: u32,
    pub cli_available: bool,
    pub app_dir: Option<String>,
    pub database_path: Option<String>,
    pub detail: Option<String>,
    pub error: Option<String>,
    pub checked_at: u64,
    pub privacy: String,
}

/// 桌面气泡只拿数量和状态，不拿标题，避免把项目名贴到桌面上。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaDesktopSummary {
    pub mode: String,
    pub count: u64,
    pub checked_at: u64,
    pub privacy: String,
}

#[derive(Debug, PartialEq)]
pub enum DbFailure {
    Missing,
    Open(String),
    SchemaDrift(String),
    Query(String),
}

impl DbFailure {
    pub fn detail(&self) -> String {
        match self {
            DbFailure::Missing => format!("{ITEMS_DB} 不存在"),
            DbFailure::Open(message) => format!("只读打开失败: {message}"),
            DbFailure::SchemaDrift(message) => format!("schema 漂移: {message}"),
            DbFailure::Query(message) => format!("查询失败: {message}"),
        }
    }
}

fn open_read_only(path: &Path) -> rusqlite::Result<rusqlite::Connection> {
    use rusqlite::{Connection, OpenFlags};
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_NO_MUTEX
        | OpenFlags::SQLITE_OPEN_URI;
    let uri = format!("file:{}?mode=ro", path.to_string_lossy().replace('\\', "/"));
    // URI 路径遇到空格/特殊字符可能解析失败，退回普通只读标志，语义仍是 mode=ro。
    match Connection::open_with_flags(uri.as_str(), flags) {
        Ok(connection) => Ok(connection),
        Err(_) => Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ),
    }
}

fn validate_item_columns(connection: &rusqlite::Connection) -> Result<(), DbFailure> {
    let mut statement = connection
        .prepare("PRAGMA table_info(items)")
        .map_err(|error| DbFailure::Query(error.to_string()))?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|error| DbFailure::Query(error.to_string()))?;
    let mut names = Vec::new();
    for row in rows.flatten() {
        names.push(row);
    }
    if names.is_empty() {
        return Err(DbFailure::SchemaDrift("items 表不存在".to_string()));
    }
    let missing: Vec<&str> = REQUIRED_ITEM_COLUMNS
        .iter()
        .copied()
        .filter(|column| !names.iter().any(|name| name == column))
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(DbFailure::SchemaDrift(format!(
            "items 缺少必需列: {}",
            missing.join(",")
        )))
    }
}

fn row_to_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<OrcaApprovalItem> {
    let uid: Option<String> = row.get(0)?;
    let number: Option<i64> = row.get(1)?;
    let owner_bot_id: Option<String> = row.get(2)?;
    let chat_id: Option<String> = row.get(3)?;
    let title: Option<String> = row.get(4)?;
    let status: Option<String> = row.get(5)?;
    let version: Option<i64> = row.get(6)?;
    let last_event_id: Option<i64> = row.get(7)?;
    let last_activity_at: Option<i64> = row.get(8)?;
    let snoozed_until: Option<i64> = row.get(9)?;
    Ok(OrcaApprovalItem {
        uid: uid.unwrap_or_default(),
        number: number.unwrap_or(0),
        owner_bot_id: owner_bot_id.unwrap_or_default(),
        bot_name: String::new(),
        chat_id: chat_id.unwrap_or_default(),
        title: title.unwrap_or_default(),
        status: status.unwrap_or_default(),
        version: version.unwrap_or(0),
        last_event_id: last_event_id
            .map(|value| format!("e{value}"))
            .unwrap_or_default(),
        last_activity_at: last_activity_at.unwrap_or(0),
        snoozed_until,
    })
}

fn sort_items(items: &mut [OrcaApprovalItem]) {
    items.sort_by(|left, right| {
        right
            .last_activity_at
            .cmp(&left.last_activity_at)
            .then(right.number.cmp(&left.number))
    });
}

const ITEMS_QUERY: &str = "SELECT uid, number, owner_bot_id, chat_id, title, status, version, \
     last_event_id, last_activity_at, snoozed_until \
     FROM items WHERE status = 'needs_you' \
     AND (snoozed_until IS NULL OR snoozed_until <= ?1)";

fn read_sqlite_items_once(
    database: &Path,
    now_ms: i64,
) -> Result<Vec<OrcaApprovalItem>, DbFailure> {
    let connection = open_read_only(database).map_err(|error| DbFailure::Open(error.to_string()))?;
    let _ = connection.busy_timeout(Duration::from_millis(500));
    // 双保险：连接级只读，任何写语句都会被 SQLite 拒绝。
    let _ = connection.execute_batch("PRAGMA query_only = ON;");
    validate_item_columns(&connection)?;

    let mut statement = connection
        .prepare(ITEMS_QUERY)
        .map_err(|error| DbFailure::Query(error.to_string()))?;
    let rows = statement
        .query_map([now_ms], row_to_item)
        .map_err(|error| DbFailure::Query(error.to_string()))?;
    let mut items = Vec::new();
    for row in rows {
        let item = row.map_err(|error| DbFailure::Query(error.to_string()))?;
        if item.status != "needs_you" {
            continue;
        }
        // 秒/毫秒混用的情况在 Rust 侧再挡一次。
        if is_snoozed_until(item.snoozed_until, now_ms) {
            continue;
        }
        items.push(item);
    }
    sort_items(&mut items);
    items.truncate(APPROVAL_MAX_ITEMS);
    Ok(items)
}

/// 只读读取 `bot-items.sqlite`；打开/查询失败重试 1 次。
pub fn read_sqlite_items(
    database: &Path,
    now_ms: i64,
) -> Result<Vec<OrcaApprovalItem>, DbFailure> {
    if !database.is_file() {
        return Err(DbFailure::Missing);
    }
    let mut last_error = None;
    for attempt in 0..2 {
        match read_sqlite_items_once(database, now_ms) {
            Ok(items) => return Ok(items),
            Err(DbFailure::Missing) => return Err(DbFailure::Missing),
            Err(DbFailure::SchemaDrift(message)) => {
                return Err(DbFailure::SchemaDrift(message));
            }
            Err(error) => {
                last_error = Some(error);
                if attempt == 0 {
                    thread::sleep(Duration::from_millis(120));
                }
            }
        }
    }
    Err(last_error.unwrap_or(DbFailure::Open("未知错误".to_string())))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotRef {
    pub id: String,
    pub name: String,
}

pub trait OrcaCli {
    fn available(&self) -> bool;
    fn list_bots(&self) -> Result<Vec<BotRef>, String>;
    fn list_need_items(&self, bot: &str) -> Result<Vec<OrcaApprovalItem>, String>;
}

pub struct SystemOrcaCli {
    pub exe: Option<PathBuf>,
    pub timeout: Duration,
}

impl SystemOrcaCli {
    pub fn detect() -> Self {
        Self {
            exe: resolve_orca_exe(),
            timeout: cli_call_timeout(),
        }
    }
}

impl OrcaCli for SystemOrcaCli {
    fn available(&self) -> bool {
        self.exe.is_some()
    }

    fn list_bots(&self) -> Result<Vec<BotRef>, String> {
        let exe = self
            .exe
            .as_ref()
            .ok_or_else(|| "未找到 orca CLI".to_string())?;
        let output = run_cli(exe, &["bot", "list", "--json"], self.timeout)?;
        parse_bot_list(&output)
    }

    fn list_need_items(&self, bot: &str) -> Result<Vec<OrcaApprovalItem>, String> {
        let exe = self
            .exe
            .as_ref()
            .ok_or_else(|| "未找到 orca CLI".to_string())?;
        let output = run_cli(
            exe,
            &[
                "bot",
                "item",
                "list",
                "--bot",
                bot,
                "--status",
                "needs_you",
                "--json",
                "--limit",
                "100",
            ],
            self.timeout,
        )?;
        parse_item_list(&output, bot)
    }
}

fn resolve_orca_exe() -> Option<PathBuf> {
    if let Some(value) = std::env::var_os("MALTESE_ORCA_CLI") {
        let path = PathBuf::from(value);
        return path.is_file().then_some(path);
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let base = PathBuf::from(local).join("Programs").join("orca");
        for candidate in [
            base.join("resources").join("bin").join("orca.exe"),
            base.join("bin").join("orca.exe"),
            base.join("orca.exe"),
        ] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let path_var = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&path_var) {
        let candidate = directory.join("orca.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn run_cli(exe: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    let mut command = Command::new(exe);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("启动 orca CLI 失败: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法读取 orca stdout".to_string())?;
    let stderr = child.stderr.take();
    let stdout_reader = thread::spawn(move || {
        let mut buffer = String::new();
        let mut stream = stdout;
        let _ = stream.read_to_string(&mut buffer);
        buffer
    });
    let stderr_reader = stderr.map(|stream| {
        thread::spawn(move || {
            let mut buffer = String::new();
            let mut stream = stream;
            let _ = stream.read_to_string(&mut buffer);
            buffer
        })
    });

    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = stdout_reader.join().unwrap_or_default();
                let stderr = stderr_reader
                    .map(|handle| handle.join().unwrap_or_default())
                    .unwrap_or_default();
                if !status.success() {
                    return Err(format!(
                        "orca CLI 退出码 {:?}: {}",
                        status.code(),
                        stderr.trim()
                    ));
                }
                return Ok(stdout);
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("orca CLI 超时".to_string());
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                let _ = child.kill();
                return Err(format!("等待 orca CLI 失败: {error}"));
            }
        }
    }
}

fn parse_bot_list(text: &str) -> Result<Vec<BotRef>, String> {
    let root: Value =
        serde_json::from_str(text).map_err(|error| format!("orca bot list JSON 无效: {error}"))?;
    if root.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(format!("orca bot list 失败: {}", cli_error_message(&root)));
    }
    let bots = root
        .pointer("/result/bots")
        .and_then(Value::as_array)
        .ok_or_else(|| "orca bot list 缺少 result.bots".to_string())?;
    let mut result = Vec::new();
    for bot in bots {
        let id = text_field(bot, "id");
        let name = text_field(bot, "name");
        if id.is_empty() || name.is_empty() {
            continue;
        }
        result.push(BotRef { id, name });
    }
    Ok(result)
}

fn parse_item_list(text: &str, fallback_bot: &str) -> Result<Vec<OrcaApprovalItem>, String> {
    let root: Value = serde_json::from_str(text)
        .map_err(|error| format!("orca bot item list JSON 无效: {error}"))?;
    if root.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(format!(
            "orca bot item list 失败: {}",
            cli_error_message(&root)
        ));
    }
    let items = root
        .pointer("/result/items")
        .and_then(Value::as_array)
        .ok_or_else(|| "orca bot item list 缺少 result.items".to_string())?;
    let bot_name = root
        .pointer("/result/botName")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback_bot);
    let mut result = Vec::new();
    for value in items {
        if let Some(item) = item_from_cli_value(value, bot_name) {
            result.push(item);
        }
    }
    Ok(result)
}

fn cli_error_message(root: &Value) -> String {
    root.get("error")
        .and_then(Value::as_str)
        .or_else(|| {
            root.pointer("/error/message")
                .and_then(Value::as_str)
        })
        .unwrap_or("未知错误")
        .to_string()
}

fn text_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn item_from_cli_value(value: &Value, fallback_bot: &str) -> Option<OrcaApprovalItem> {
    let uid = text_field(value, "uid");
    if uid.is_empty() {
        return None;
    }
    let status = text_field(value, "status");
    if !status.is_empty() && status != "needs_you" {
        return None;
    }
    let owner_bot_id = value
        .pointer("/owner/botId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let bot_name = value
        .pointer("/owner/name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())
        .unwrap_or(fallback_bot)
        .to_string();
    Some(OrcaApprovalItem {
        uid,
        number: value.get("number").and_then(Value::as_i64).unwrap_or(0),
        owner_bot_id,
        bot_name,
        chat_id: value
            .pointer("/chat/id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        title: text_field(value, "title"),
        status: if status.is_empty() {
            "needs_you".to_string()
        } else {
            status
        },
        version: value.get("version").and_then(Value::as_i64).unwrap_or(0),
        last_event_id: match value.get("lastEventId") {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Number(number)) => number
                .as_i64()
                .map(|id| format!("e{id}"))
                .unwrap_or_default(),
            _ => String::new(),
        },
        last_activity_at: value
            .get("lastActivityAt")
            .and_then(Value::as_i64)
            .unwrap_or(0),
        snoozed_until: value.get("snoozedUntil").and_then(Value::as_i64),
    })
}

#[derive(Clone, Debug)]
pub struct CachedBotItems {
    pub at: u64,
    pub items: Vec<OrcaApprovalItem>,
}

#[derive(Debug, Default)]
pub struct ApprovalCache {
    pub bot_names: HashMap<String, String>,
    pub bot_names_at: u64,
    pub bot_list: Vec<BotRef>,
    pub bot_list_at: u64,
    pub cli_items: HashMap<String, CachedBotItems>,
}

fn bot_list_cached(
    cache: &mut ApprovalCache,
    cli: &dyn OrcaCli,
    now: u64,
) -> Result<Vec<BotRef>, String> {
    if !cache.bot_list.is_empty()
        && now.saturating_sub(cache.bot_list_at) <= CLI_BOT_LIST_TTL_MS
    {
        return Ok(cache.bot_list.clone());
    }
    let bots = cli.list_bots()?;
    for bot in &bots {
        cache.bot_names.insert(bot.id.clone(), bot.name.clone());
    }
    cache.bot_names_at = now;
    cache.bot_list = bots.clone();
    cache.bot_list_at = now;
    Ok(bots)
}

fn resolve_bot_names(
    cache: &mut ApprovalCache,
    cli: &dyn OrcaCli,
    mut items: Vec<OrcaApprovalItem>,
    now: u64,
) -> Vec<OrcaApprovalItem> {
    let unknown: Vec<String> = items
        .iter()
        .map(|item| item.owner_bot_id.clone())
        .filter(|id| !id.is_empty() && !cache.bot_names.contains_key(id))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let stale = now.saturating_sub(cache.bot_names_at) > BOT_NAME_TTL_MS;
    if cli.available() && (stale || !unknown.is_empty()) {
        match cli.list_bots() {
            Ok(bots) => {
                for bot in bots {
                    cache.bot_names.insert(bot.id, bot.name);
                }
                cache.bot_names_at = now;
            }
            Err(error) => {
                eprintln!("[orca-monitor] bot 名解析失败，保留 owner id: {error}");
            }
        }
    }
    for item in &mut items {
        if item.bot_name.is_empty() {
            if let Some(name) = cache.bot_names.get(&item.owner_bot_id) {
                item.bot_name = name.clone();
            }
        }
    }
    items
}

fn dedupe_items(items: &mut Vec<OrcaApprovalItem>) {
    sort_items(items);
    let mut seen = HashSet::new();
    items.retain(|item| !item.uid.is_empty() && seen.insert(item.uid.clone()));
    items.truncate(APPROVAL_MAX_ITEMS);
}

/// CLI 兜底：按 bot 逐个查 needs_you，命中结果缓存 60s，单轮总预算 8s。
fn cli_approvals(
    cache: &mut ApprovalCache,
    cli: &dyn OrcaCli,
    now: u64,
    clock: &dyn Fn() -> u64,
) -> Result<(Vec<OrcaApprovalItem>, bool, u32), String> {
    let bots = bot_list_cached(cache, cli, now)?;
    let start = clock();
    let mut items: Vec<OrcaApprovalItem> = Vec::new();
    let mut pending = 0u32;
    let mut scanned = 0u32;
    let mut failures: Vec<String> = Vec::new();

    for bot in bots.iter().take(CLI_MAX_BOTS) {
        if let Some(cached) = cache.cli_items.get(&bot.name) {
            if now.saturating_sub(cached.at) <= CLI_ITEM_TTL_MS {
                items.extend(cached.items.clone());
                continue;
            }
        }
        if clock().saturating_sub(start) >= CLI_TOTAL_BUDGET_MS {
            pending += 1;
            continue;
        }
        match cli.list_need_items(&bot.name) {
            Ok(mut fresh) => {
                for item in &mut fresh {
                    if item.bot_name.is_empty() {
                        item.bot_name = bot.name.clone();
                    }
                    if item.owner_bot_id.is_empty() {
                        item.owner_bot_id = bot.id.clone();
                    }
                }
                cache.cli_items.insert(
                    bot.name.clone(),
                    CachedBotItems {
                        at: now,
                        items: fresh.clone(),
                    },
                );
                items.extend(fresh);
                scanned += 1;
            }
            Err(error) => failures.push(format!("{}: {error}", bot.name)),
        }
    }

    if scanned == 0 && pending == 0 && items.is_empty() && !failures.is_empty() {
        return Err(format!("CLI 全部失败: {}", failures.join("; ")));
    }
    if !failures.is_empty() {
        eprintln!("[orca-monitor] CLI 部分 bot 查询失败: {}", failures.join("; "));
    }
    items.retain(|item| !is_snoozed_until(item.snoozed_until, now as i64));
    dedupe_items(&mut items);
    Ok((items, pending == 0 && failures.is_empty(), pending))
}

fn finish_approvals(mut snapshot: OrcaApprovalsSnapshot) -> OrcaApprovalsSnapshot {
    sort_items(&mut snapshot.items);
    snapshot.count = snapshot.items.len() as u64;
    snapshot
}

pub fn approvals_snapshot(
    state: &mut MonitorState,
    paths: Option<&OrcaPaths>,
    cli: &dyn OrcaCli,
    now: u64,
) -> OrcaApprovalsSnapshot {
    let mut snapshot = OrcaApprovalsSnapshot {
        mode: MODE_NOT_INSTALLED.to_string(),
        complete: true,
        pending_bots: 0,
        cli_available: cli.available(),
        checked_at: now,
        privacy: APPROVAL_PRIVACY_NOTE.to_string(),
        ..Default::default()
    };
    if let Some(found) = paths {
        snapshot.app_dir = Some(found.app_dir.display().to_string());
        snapshot.database_path = Some(found.items_db().display().to_string());
    }

    // 1) 主路径：只读 SQLite。
    if let Some(found) = paths {
        if found.items_db().is_file() {
            match read_sqlite_items(&found.items_db(), now as i64) {
                Ok(items) => {
                    let items = resolve_bot_names(&mut state.approvals, cli, items, now);
                    snapshot.mode = MODE_SQLITE.to_string();
                    snapshot.items = items;
                    snapshot.detail = None;
                    snapshot.error = None;
                    return finish_approvals(snapshot);
                }
                Err(failure) => {
                    eprintln!(
                        "[orca-monitor] SQLite 不可用，转 CLI 兜底: {}",
                        failure.detail()
                    );
                    snapshot.detail = Some(failure.detail());
                }
            }
        } else {
            snapshot.detail = Some(format!("{ITEMS_DB} 不存在"));
        }
    } else {
        snapshot.detail = Some("%APPDATA%\\orca 不存在".to_string());
    }

    // 2) 兜底：Orca CLI。
    if cli.available() {
        let clock = || now_ms();
        match cli_approvals(&mut state.approvals, cli, now, &clock) {
            Ok((items, complete, pending)) => {
                snapshot.mode = MODE_CLI_FALLBACK.to_string();
                snapshot.items = items;
                snapshot.complete = complete;
                snapshot.pending_bots = pending;
                snapshot.error = None;
                return finish_approvals(snapshot);
            }
            Err(error) => {
                snapshot.mode = MODE_ORCA_UNAVAILABLE.to_string();
                snapshot.error = Some(error);
            }
        }
    } else if !paths.map(|found| found.exists()).unwrap_or(false) {
        snapshot.mode = MODE_NOT_INSTALLED.to_string();
    } else {
        snapshot.mode = MODE_ORCA_UNAVAILABLE.to_string();
        snapshot.error = Some("orca CLI 未安装或不可用".to_string());
    }

    finish_approvals(snapshot)
}

pub fn desktop_summary(snapshot: &OrcaApprovalsSnapshot) -> OrcaDesktopSummary {
    OrcaDesktopSummary {
        mode: snapshot.mode.clone(),
        count: snapshot.count,
        checked_at: snapshot.checked_at,
        privacy: DESKTOP_PRIVACY_NOTE.to_string(),
    }
}

// ---------------------------------------------------------------------------
// Orca 外部用量（JSON）
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaUsageTotals {
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaUsageDay {
    pub day: String,
    pub total_tokens: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaUsageProvider {
    pub provider: String,
    pub label: String,
    pub file_name: String,
    pub available: bool,
    pub status: String,
    pub schema_version: Option<u64>,
    pub session_count: u64,
    pub totals: OrcaUsageTotals,
    /// `dailyAggregates` / `sessions` / `none`
    pub totals_source: String,
    pub by_model: BTreeMap<String, u64>,
    pub recent_days: Vec<OrcaUsageDay>,
    pub last_scan_completed_at: Option<i64>,
    pub cache_hit: bool,
    pub error: Option<String>,
}

impl OrcaUsageProvider {
    fn empty(provider: &str, label: &str, file_name: &str) -> Self {
        Self {
            provider: provider.to_string(),
            label: label.to_string(),
            file_name: file_name.to_string(),
            available: false,
            status: STATUS_MISSING.to_string(),
            schema_version: None,
            session_count: 0,
            totals: OrcaUsageTotals::default(),
            totals_source: "none".to_string(),
            by_model: BTreeMap::new(),
            recent_days: Vec::new(),
            last_scan_completed_at: None,
            cache_hit: false,
            error: None,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrcaUsageSnapshot {
    pub mode: String,
    pub checked_at: u64,
    pub providers: Vec<OrcaUsageProvider>,
    pub covered_models: Vec<String>,
    pub covered_labels: Vec<String>,
    pub uncovered_models: Vec<String>,
    pub uncovered_note: String,
    pub last_scan_completed_at: Option<i64>,
    pub scope_note: String,
    /// 固定 false：Orca 用量永远不并入 Maltese 本地总量。
    pub merged_with_local: bool,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
struct ParsedUsage {
    schema_version: Option<u64>,
    session_count: u64,
    totals: OrcaUsageTotals,
    totals_source: String,
    by_model: BTreeMap<String, u64>,
    recent_days: Vec<OrcaUsageDay>,
    last_scan_completed_at: Option<i64>,
}

impl Default for ParsedUsage {
    fn default() -> Self {
        Self {
            schema_version: Some(USAGE_SCHEMA_VERSION),
            session_count: 0,
            totals: OrcaUsageTotals::default(),
            totals_source: "none".to_string(),
            by_model: BTreeMap::new(),
            recent_days: Vec::new(),
            last_scan_completed_at: None,
        }
    }
}

#[derive(Debug, PartialEq)]
enum UsageParseError {
    Json(String),
    UnsupportedSchema(Option<u64>),
}

fn json_u64(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(number)) => number
            .as_u64()
            .or_else(|| number.as_i64().map(|raw| raw.max(0) as u64))
            .or_else(|| {
                number.as_f64().map(|raw| {
                    if raw.is_finite() && raw > 0.0 {
                        raw as u64
                    } else {
                        0
                    }
                })
            })
            .unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse::<u64>().unwrap_or(0),
        _ => 0,
    }
}

fn json_i64_opt(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|raw| raw as i64))
            .or_else(|| number.as_u64().map(|raw| raw as i64)),
        Some(Value::String(text)) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn json_text(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).unwrap_or_default().to_string()
}

fn array_of<'a>(root: &'a Value, key: &str) -> &'a [Value] {
    root.get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// 解析 schemaVersion 7 的 Orca 用量文件。字段缺失一律按 0/空处理。
fn parse_usage_json(text: &str) -> Result<ParsedUsage, UsageParseError> {
    let root: Value = serde_json::from_str(text).map_err(|error| UsageParseError::Json(error.to_string()))?;
    let schema_version = root.get("schemaVersion").and_then(|value| {
        if json_u64(Some(value)) > 0 {
            Some(json_u64(Some(value)))
        } else {
            None
        }
    });
    if schema_version != Some(USAGE_SCHEMA_VERSION) {
        return Err(UsageParseError::UnsupportedSchema(schema_version));
    }

    let sessions = array_of(&root, "sessions");
    let daily = array_of(&root, "dailyAggregates");
    let mut parsed = ParsedUsage {
        schema_version,
        session_count: sessions.len() as u64,
        last_scan_completed_at: root
            .pointer("/scanState/lastScanCompletedAt")
            .and_then(|value| json_i64_opt(Some(value))),
        ..Default::default()
    };

    if !daily.is_empty() {
        parsed.totals_source = "dailyAggregates".to_string();
        let mut per_day: BTreeMap<String, u64> = BTreeMap::new();
        for entry in daily {
            let total = json_u64(entry.get("totalTokens"));
            parsed.totals.total_tokens += total;
            parsed.totals.input_tokens += json_u64(entry.get("inputTokens"));
            parsed.totals.cached_input_tokens += json_u64(entry.get("cachedInputTokens"));
            parsed.totals.output_tokens += json_u64(entry.get("outputTokens"));
            parsed.totals.reasoning_output_tokens +=
                json_u64(entry.get("reasoningOutputTokens"));
            let model = json_text(entry.get("model"));
            if !model.is_empty() {
                *parsed.by_model.entry(model).or_default() += total;
            }
            let day = json_text(entry.get("day"));
            if !day.is_empty() {
                *per_day.entry(day).or_default() += total;
            }
        }
        parsed.recent_days = per_day
            .into_iter()
            .map(|(day, total_tokens)| OrcaUsageDay { day, total_tokens })
            .collect();
    } else if !sessions.is_empty() {
        parsed.totals_source = "sessions".to_string();
        for entry in sessions {
            let total = json_u64(entry.get("totalTokens"));
            parsed.totals.total_tokens += total;
            parsed.totals.input_tokens += json_u64(entry.get("totalInputTokens"));
            parsed.totals.cached_input_tokens += json_u64(entry.get("totalCachedInputTokens"));
            parsed.totals.output_tokens += json_u64(entry.get("totalOutputTokens"));
            parsed.totals.reasoning_output_tokens +=
                json_u64(entry.get("totalReasoningOutputTokens"));
            let model = json_text(entry.get("primaryModel"));
            if !model.is_empty() {
                *parsed.by_model.entry(model).or_default() += total;
            }
        }
    } else {
        parsed.totals_source = "none".to_string();
    }

    if parsed.recent_days.len() > USAGE_RECENT_DAYS {
        let skip = parsed.recent_days.len() - USAGE_RECENT_DAYS;
        parsed.recent_days.drain(0..skip);
    }
    Ok(parsed)
}

#[derive(Clone, Debug)]
struct CachedUsageFile {
    signature: (u64, u64),
    provider: OrcaUsageProvider,
}

#[derive(Debug, Default)]
pub struct UsageCache {
    entries: HashMap<PathBuf, CachedUsageFile>,
}

fn file_signature(path: &Path) -> Option<(u64, u64)> {
    let metadata = fs::metadata(path).ok()?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    Some((modified, metadata.len()))
}

fn provider_from_file(
    path: &Path,
    provider: &str,
    label: &str,
    cache: &mut UsageCache,
) -> OrcaUsageProvider {
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut result = OrcaUsageProvider::empty(provider, label, &file_name);
    let Some(signature) = file_signature(path) else {
        result.error = Some("文件不存在或不可读".to_string());
        return result;
    };
    result.available = true;

    if let Some(cached) = cache.entries.get(path) {
        if cached.signature == signature {
            let mut provider = cached.provider.clone();
            provider.cache_hit = true;
            return provider;
        }
    }

    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) => {
            result.status = STATUS_IO_ERROR.to_string();
            result.error = Some(error.to_string());
            return result;
        }
    };
    parse_provider_text(path, &text, signature, result, cache)
}

fn parse_provider_text(
    path: &Path,
    text: &str,
    signature: (u64, u64),
    mut result: OrcaUsageProvider,
    cache: &mut UsageCache,
) -> OrcaUsageProvider {
    match parse_usage_json(text) {
        Ok(parsed) => {
            let empty = parsed.session_count == 0 && parsed.recent_days.is_empty();
            result.status = if empty {
                STATUS_EMPTY.to_string()
            } else {
                STATUS_OK.to_string()
            };
            result.schema_version = parsed.schema_version;
            result.session_count = parsed.session_count;
            result.totals = parsed.totals;
            result.totals_source = parsed.totals_source;
            result.by_model = parsed.by_model;
            result.recent_days = parsed.recent_days;
            result.last_scan_completed_at = parsed.last_scan_completed_at;

            // 变化检测：mtime 变了但 lastScanCompletedAt 与总量都没变，复用上次结果。
            let reusable = cache.entries.get(path).and_then(|cached| {
                let old = &cached.provider;
                (old.last_scan_completed_at == result.last_scan_completed_at
                    && old.totals == result.totals
                    && old.session_count == result.session_count
                    && old.status == result.status)
                    .then(|| old.clone())
            });
            if let Some(mut old) = reusable {
                old.cache_hit = true;
                cache.entries.insert(
                    path.to_path_buf(),
                    CachedUsageFile {
                        signature,
                        provider: old.clone(),
                    },
                );
                return old;
            }
        }
        Err(UsageParseError::UnsupportedSchema(version)) => {
            result.status = STATUS_UNSUPPORTED_SCHEMA.to_string();
            result.schema_version = version;
            result.error = Some(format!(
                "schemaVersion {:?} ≠ {USAGE_SCHEMA_VERSION}，已停止解析",
                version
            ));
        }
        Err(UsageParseError::Json(message)) => {
            result.status = STATUS_PARSE_ERROR.to_string();
            result.error = Some(message);
        }
    }

    cache.entries.insert(
        path.to_path_buf(),
        CachedUsageFile {
            signature,
            provider: result.clone(),
        },
    );
    result
}

pub fn usage_snapshot(
    state: &mut MonitorState,
    paths: Option<&OrcaPaths>,
    now: u64,
) -> OrcaUsageSnapshot {
    let mut snapshot = OrcaUsageSnapshot {
        mode: MODE_NOT_INSTALLED.to_string(),
        checked_at: now,
        covered_models: vec!["codex".to_string(), "claude".to_string()],
        covered_labels: vec!["Codex".to_string(), "Claude".to_string()],
        uncovered_models: vec![
            "Kimi".to_string(),
            "GLM".to_string(),
            "DeepSeek".to_string(),
            // 这里的「未覆盖」只指本地用量 JSON 不扫描 Antigravity 的 token 消耗；
            // Antigravity 的额度（rateLimits.buckets）由 `orca_cli_usage` 的模型额度面板展示。
            "Antigravity".to_string(),
            "Doubao".to_string(),
        ],
        uncovered_note:
            "Orca 用量文件只覆盖 Codex/Claude 的 token 消耗；其余模型/Agent 的 token 未覆盖、不估算（Antigravity 的额度见「模型额度」）。"
                .to_string(),
        scope_note: SCOPE_NOTE.to_string(),
        merged_with_local: false,
        ..Default::default()
    };

    let Some(found) = paths else {
        snapshot.detail = Some("%APPDATA% 不可用，读不到 Orca 用量".to_string());
        return snapshot;
    };

    let codex = provider_from_file(&found.codex_usage(), "codex", "Codex", &mut state.usage);
    let claude = provider_from_file(&found.claude_usage(), "claude", "Claude", &mut state.usage);
    let usable = |provider: &OrcaUsageProvider| {
        provider.status == STATUS_OK || provider.status == STATUS_EMPTY
    };
    let failed = |provider: &OrcaUsageProvider| {
        provider.status != STATUS_OK && provider.status != STATUS_EMPTY
    };
    snapshot.last_scan_completed_at = codex
        .last_scan_completed_at
        .into_iter()
        .chain(claude.last_scan_completed_at)
        .max();
    let any_usable = usable(&codex) || usable(&claude);
    let any_failed = failed(&codex) || failed(&claude);
    snapshot.mode = if any_usable && any_failed {
        "partial".to_string()
    } else if any_usable {
        STATUS_OK.to_string()
    } else if codex.status == STATUS_MISSING && claude.status == STATUS_MISSING {
        if found.exists() {
            MODE_ORCA_UNAVAILABLE.to_string()
        } else {
            MODE_NOT_INSTALLED.to_string()
        }
    } else {
        "partial".to_string()
    };
    snapshot.providers = vec![codex, claude];
    snapshot
}

// ---------------------------------------------------------------------------
// 进程内状态与 Tauri 命令
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct MonitorState {
    pub approvals: ApprovalCache,
    pub usage: UsageCache,
    pub last_approvals: Option<OrcaApprovalsSnapshot>,
}

fn shared_state() -> &'static Mutex<MonitorState> {
    static STATE: OnceLock<Mutex<MonitorState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(MonitorState::default()))
}

fn lock_state() -> MutexGuard<'static, MonitorState> {
    shared_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 审批缓存/CLI 读取的 I/O 串行锁。它只保护“缓存未命中时的刷新”，
/// 不持有 `MonitorState` 锁，避免 SQLite/CLI 慢查询堵住 Tauri 其他命令。
fn approvals_io_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// 本地用量文件扫描的 I/O 串行锁，语义同 `approvals_io_lock`。
fn usage_io_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn cached_approvals() -> Option<OrcaApprovalsSnapshot> {
    let guard = lock_state();
    guard
        .last_approvals
        .as_ref()
        .filter(|snapshot| now_ms().saturating_sub(snapshot.checked_at) <= APPROVAL_SNAPSHOT_TTL_MS)
        .cloned()
}

fn snapshot_approvals() -> OrcaApprovalsSnapshot {
    if let Some(snapshot) = cached_approvals() {
        return snapshot;
    }

    // 缓存未命中：先拿 I/O 锁，再复核缓存（另一个线程可能刚刷新完），
    // 但全程不持有 `MonitorState` 的全局锁。
    let _io_guard = approvals_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(snapshot) = cached_approvals() {
        return snapshot;
    }

    let paths = OrcaPaths::detect();
    let cli = SystemOrcaCli::detect();
    let mut state = {
        let mut guard = lock_state();
        MonitorState {
            approvals: std::mem::take(&mut guard.approvals),
            ..Default::default()
        }
    };
    let snapshot = approvals_snapshot(&mut state, paths.as_ref(), &cli, now_ms());

    // 短锁提交：只把审批缓存和最后快照写回，不覆盖用量缓存。
    {
        let mut guard = lock_state();
        guard.approvals = state.approvals;
        guard.last_approvals = Some(snapshot.clone());
    }
    snapshot
}

fn usage_snapshot_global() -> OrcaUsageSnapshot {
    let _io_guard = usage_io_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let paths = OrcaPaths::detect();
    let mut state = {
        let mut guard = lock_state();
        MonitorState {
            usage: std::mem::take(&mut guard.usage),
            ..Default::default()
        }
    };
    let snapshot = usage_snapshot(&mut state, paths.as_ref(), now_ms());
    let mut guard = lock_state();
    guard.usage = state.usage;
    snapshot
}

fn approvals_task_error(error: impl std::fmt::Display) -> OrcaApprovalsSnapshot {
    OrcaApprovalsSnapshot {
        mode: MODE_ORCA_UNAVAILABLE.to_string(),
        error: Some(format!("Orca 监控后台任务失败: {error}")),
        checked_at: now_ms(),
        privacy: APPROVAL_PRIVACY_NOTE.to_string(),
        ..Default::default()
    }
}

async fn blocking_approvals() -> OrcaApprovalsSnapshot {
    match tauri::async_runtime::spawn_blocking(snapshot_approvals).await {
        Ok(snapshot) => snapshot,
        Err(error) => approvals_task_error(error),
    }
}

#[tauri::command]
pub async fn orca_monitor_approvals() -> OrcaApprovalsSnapshot {
    blocking_approvals().await
}

#[tauri::command]
pub async fn orca_monitor_desktop_summary() -> OrcaDesktopSummary {
    let snapshot = blocking_approvals().await;
    desktop_summary(&snapshot)
}

#[tauri::command]
pub async fn orca_monitor_usage() -> OrcaUsageSnapshot {
    match tauri::async_runtime::spawn_blocking(usage_snapshot_global).await {
        Ok(snapshot) => snapshot,
        Err(error) => {
            eprintln!("[orca-monitor] 用量后台任务失败: {error}");
            usage_snapshot(&mut MonitorState::default(), None, now_ms())
        }
    }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "maltese-orca-monitor-{tag}-{}-{unique}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("创建临时目录");
        dir
    }

    fn create_items_table(path: &Path, with_required_columns: bool) -> rusqlite::Connection {
        let connection = rusqlite::Connection::open(path).expect("打开临时库");
        let script = if with_required_columns {
            "CREATE TABLE items (
                uid TEXT PRIMARY KEY,
                number INTEGER NOT NULL,
                owner_bot_id TEXT NOT NULL,
                chat_id TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT,
                status TEXT NOT NULL,
                version INTEGER NOT NULL,
                last_event_id INTEGER NOT NULL,
                last_activity_at INTEGER NOT NULL,
                snoozed_until INTEGER
            );
            CREATE INDEX idx_items_owner_open ON items(owner_bot_id, status);"
        } else {
            // 少 snoozed_until，模拟 Orca 升级后的 schema 漂移
            "CREATE TABLE items (
                uid TEXT PRIMARY KEY,
                number INTEGER NOT NULL,
                owner_bot_id TEXT NOT NULL,
                chat_id TEXT NOT NULL,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                version INTEGER NOT NULL,
                last_event_id INTEGER NOT NULL,
                last_activity_at INTEGER NOT NULL
            );"
        };
        connection.execute_batch(script).expect("建表");
        connection
    }

    fn insert_item(
        connection: &rusqlite::Connection,
        uid: &str,
        number: i64,
        status: &str,
        last_event_id: i64,
        last_activity_at: i64,
        snoozed_until: Option<i64>,
    ) {
        connection
            .execute(
                "INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status,
                 version, last_event_id, last_activity_at, snoozed_until)
                 VALUES (?1, ?2, 'bot-1', 'chat-1', 'T-15 测试', ?3, 1, ?4, ?5, ?6)",
                rusqlite::params![uid, number, status, last_event_id, last_activity_at, snoozed_until],
            )
            .expect("插入待办");
    }

    /// 给缺 `snoozed_until` 的漂移 schema 用：只写存在的列。
    fn insert_item_legacy(
        connection: &rusqlite::Connection,
        uid: &str,
        number: i64,
        status: &str,
        last_event_id: i64,
        last_activity_at: i64,
    ) {
        connection
            .execute(
                "INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status,
                 version, last_event_id, last_activity_at)
                 VALUES (?1, ?2, 'bot-1', 'chat-1', 'T-15 测试', ?3, 1, ?4, ?5)",
                rusqlite::params![uid, number, status, last_event_id, last_activity_at],
            )
            .expect("插入待办（无 snoozed_until）");
    }

    struct FakeCli {
        available: bool,
        bots: Vec<BotRef>,
        items: HashMap<String, Vec<OrcaApprovalItem>>,
        cost_ms: u64,
        clock: std::rc::Rc<std::cell::Cell<u64>>,
        fail_all: bool,
        fail_bots: HashSet<String>,
    }

    impl FakeCli {
        fn new() -> Self {
            Self {
                available: true,
                bots: Vec::new(),
                items: HashMap::new(),
                cost_ms: 0,
                clock: std::rc::Rc::new(std::cell::Cell::new(0)),
                fail_all: false,
                fail_bots: HashSet::new(),
            }
        }

        fn missing() -> Self {
            Self {
                available: false,
                ..Self::new()
            }
        }

        fn with_bot(mut self, id: &str, name: &str, items: Vec<OrcaApprovalItem>) -> Self {
            self.bots.push(BotRef {
                id: id.to_string(),
                name: name.to_string(),
            });
            self.items.insert(name.to_string(), items);
            self
        }

        fn failing_bot(mut self, name: &str) -> Self {
            self.fail_bots.insert(name.to_string());
            self
        }

        fn charge(&self) {
            self.clock.set(self.clock.get() + self.cost_ms);
        }
    }

    impl OrcaCli for FakeCli {
        fn available(&self) -> bool {
            self.available
        }

        fn list_bots(&self) -> Result<Vec<BotRef>, String> {
            self.charge();
            if self.fail_all {
                return Err("fake bot list failed".to_string());
            }
            Ok(self.bots.clone())
        }

        fn list_need_items(&self, bot: &str) -> Result<Vec<OrcaApprovalItem>, String> {
            self.charge();
            if self.fail_all || self.fail_bots.contains(bot) {
                return Err("fake item list failed".to_string());
            }
            Ok(self.items.get(bot).cloned().unwrap_or_default())
        }
    }

    fn sample_item(uid: &str, number: i64, bot: &str) -> OrcaApprovalItem {
        OrcaApprovalItem {
            uid: uid.to_string(),
            number,
            owner_bot_id: "bot-1".to_string(),
            bot_name: bot.to_string(),
            chat_id: "chat-1".to_string(),
            title: "T-15 测试".to_string(),
            status: "needs_you".to_string(),
            version: 1,
            last_event_id: "e1".to_string(),
            last_activity_at: 1_790_000_000_000,
            snoozed_until: None,
        }
    }

    #[test]
    fn sqlite_read_is_readonly_and_keeps_bytes_and_mtime() {
        let dir = temp_dir("readonly");
        let database = dir.join(ITEMS_DB);
        {
            let connection = create_items_table(&database, true);
            insert_item(&connection, "uid-a", 1, "needs_you", 10, 1000, None);
            insert_item(&connection, "uid-b", 2, "done", 11, 2000, None);
        }
        let before_bytes = fs::read(&database).expect("读取原始库");
        let before_modified = fs::metadata(&database)
            .and_then(|metadata| metadata.modified())
            .expect("原始 mtime");

        let items = read_sqlite_items(&database, 1_800_000_000_000).expect("只读查询");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].uid, "uid-a");

        let after_bytes = fs::read(&database).expect("读取结果库");
        let after_modified = fs::metadata(&database)
            .and_then(|metadata| metadata.modified())
            .expect("结果 mtime");
        assert_eq!(before_bytes, after_bytes, "只读读取不能改变库字节");
        assert_eq!(before_modified, after_modified, "只读读取不能改变 mtime");
        assert!(!dir.join("bot-items.sqlite-wal").exists());
        assert!(!dir.join("bot-items.sqlite-shm").exists());
        assert!(!dir.join("bot-items.sqlite-journal").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn snoozed_items_are_filtered_for_ms_and_legacy_seconds() {
        let dir = temp_dir("snooze");
        let database = dir.join(ITEMS_DB);
        {
            let connection = create_items_table(&database, true);
            insert_item(&connection, "uid-open", 1, "needs_you", 1, 1000, None);
            let now = 1_800_000_000_000i64;
            insert_item(&connection, "uid-future", 2, "needs_you", 2, 2000, Some(now + 60_000));
            insert_item(&connection, "uid-past", 3, "needs_you", 3, 3000, Some(now - 60_000));
            // 秒级 snoozed_until（未来 60s）
            insert_item(
                &connection,
                "uid-seconds",
                4,
                "needs_you",
                4,
                4000,
                Some(now / 1000 + 60),
            );
        }
        let items = read_sqlite_items(&database, 1_800_000_000_000).expect("只读查询");
        let uids: Vec<&str> = items.iter().map(|item| item.uid.as_str()).collect();
        assert_eq!(uids, vec!["uid-past", "uid-open"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_drift_is_reported() {
        let dir = temp_dir("drift");
        let database = dir.join(ITEMS_DB);
        {
            let connection = create_items_table(&database, false);
            insert_item_legacy(&connection, "uid-a", 1, "needs_you", 1, 1000);
        }
        match read_sqlite_items(&database, 1_800_000_000_000) {
            Err(DbFailure::SchemaDrift(message)) => {
                assert!(message.contains("snoozed_until"), "缺少列要报清楚: {message}");
            }
            other => panic!("期望 schema 漂移，实际 {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_db_falls_back_to_cli() {
        let dir = temp_dir("fallback");
        let paths = OrcaPaths {
            app_dir: dir.clone(),
        };
        let cli = FakeCli::new()
            .with_bot("bot-1", "maltese-dev-3", vec![sample_item("uid-a", 1, "maltese-dev-3")]);
        let mut state = MonitorState::default();
        let snapshot = approvals_snapshot(&mut state, Some(&paths), &cli, 1_800_000_000_000);
        assert_eq!(snapshot.mode, MODE_CLI_FALLBACK);
        assert_eq!(snapshot.count, 1);
        assert!(snapshot.complete);
        assert!(snapshot.detail.is_some(), "要说明为什么降级");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sqlite_path_resolves_bot_names() {
        let dir = temp_dir("names");
        let database = dir.join(ITEMS_DB);
        {
            let connection = create_items_table(&database, true);
            insert_item(&connection, "uid-a", 1, "needs_you", 1, 1000, None);
        }
        let paths = OrcaPaths {
            app_dir: dir.clone(),
        };
        let cli = FakeCli::new().with_bot("bot-1", "maltese-dev-3", Vec::new());
        let mut state = MonitorState::default();
        let snapshot = approvals_snapshot(&mut state, Some(&paths), &cli, 1_800_000_000_000);
        assert_eq!(snapshot.mode, MODE_SQLITE);
        assert_eq!(snapshot.count, 1);
        assert_eq!(snapshot.items[0].bot_name, "maltese-dev-3");
        assert!(snapshot.items[0].last_event_id.starts_with('e'));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_orca_reports_not_installed() {
        let mut state = MonitorState::default();
        let cli = FakeCli::missing();
        let snapshot = approvals_snapshot(&mut state, None, &cli, 1_800_000_000_000);
        assert_eq!(snapshot.mode, MODE_NOT_INSTALLED);
        assert_eq!(snapshot.count, 0);
        assert!(!snapshot.cli_available);
    }

    #[test]
    fn broken_db_and_missing_cli_reports_unavailable() {
        let dir = temp_dir("unavailable");
        let database = dir.join(ITEMS_DB);
        {
            let connection = create_items_table(&database, false);
            insert_item_legacy(&connection, "uid-a", 1, "needs_you", 1, 1000);
        }
        let paths = OrcaPaths { app_dir: dir.clone() };
        let mut state = MonitorState::default();
        let snapshot = approvals_snapshot(&mut state, Some(&paths), &FakeCli::missing(), 1_800_000_000_000);
        assert_eq!(snapshot.mode, MODE_ORCA_UNAVAILABLE);
        assert!(snapshot.error.is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_budget_reports_partial_and_dedupes() {
        let mut state = MonitorState::default();
        let mut cli = FakeCli::new();
        cli.cost_ms = 4_000;
        for index in 0..5 {
            cli = cli.with_bot(
                &format!("bot-{index}"),
                &format!("bot-{index}"),
                vec![sample_item(&format!("uid-{index}"), index, &format!("bot-{index}"))],
            );
        }
        let clock = cli.clock.clone();
        let now = 1_800_000_000_000u64;
        let result = cli_approvals(
            &mut state.approvals,
            &cli,
            now,
            &|| clock.get(),
        )
        .expect("CLI 兜底");
        assert!(!result.1, "预算耗尽要标记不完整");
        assert_eq!(result.2, 3);
        assert_eq!(result.0.len(), 2);
    }

    #[test]
    fn cli_budget_is_complete_when_all_bots_fit() {
        let mut state = MonitorState::default();
        let mut cli = FakeCli::new();
        cli.cost_ms = 100;
        cli = cli.with_bot("bot-1", "bot-1", vec![sample_item("uid-1", 1, "bot-1")]);
        cli = cli.with_bot("bot-2", "bot-2", vec![sample_item("uid-2", 2, "bot-2")]);
        let clock = cli.clock.clone();
        let result = cli_approvals(&mut state.approvals, &cli, 1_800_000_000_000, &|| clock.get())
            .expect("CLI 兜底");
        assert!(result.1);
        assert_eq!(result.0.len(), 2);
    }

    #[test]
    fn cli_partial_failure_without_pending_is_incomplete() {
        let mut state = MonitorState::default();
        let mut cli = FakeCli::new();
        cli.cost_ms = 100;
        cli = cli.with_bot("bot-1", "bot-1", vec![sample_item("uid-1", 1, "bot-1")]);
        cli = cli.with_bot("bot-2", "bot-2", Vec::new()).failing_bot("bot-2");
        let clock = cli.clock.clone();
        let result = cli_approvals(&mut state.approvals, &cli, 1_800_000_000_000, &|| clock.get())
            .expect("部分失败仍有可用结果");
        assert!(!result.1, "部分 bot 失败且无 pending 时不能标记完整");
        assert_eq!(result.2, 0);
        assert_eq!(result.0.len(), 1);
    }

    #[test]
    fn cli_item_json_ignores_description_and_maps_fields() {
        let text = serde_json::json!({
            "id": "evt",
            "ok": true,
            "result": {
                "botId": "c2278a17-75aa-46f6-8708-943a8387b7f1",
                "botName": "maltese-dev-3",
                "items": [{
                    "uid": "3af47036-435c-4db3-9f64-85653558f45e",
                    "number": 43,
                    "owner": { "botId": "c2278a17-75aa-46f6-8708-943a8387b7f1", "name": "maltese-dev-3" },
                    "title": "T-15-S1",
                    "description": "不该出现在返回结构里的正文",
                    "doneMeans": "同样不该出现",
                    "status": "needs_you",
                    "chat": { "id": "chat-1", "kind": "home", "title": "Home" },
                    "version": 3,
                    "lastEventId": "e457",
                    "lastActivityAt": 1796267450876i64,
                    "snoozedUntil": null
                }]
            }
        })
        .to_string();
        let items = parse_item_list(&text, "fallback").expect("解析 CLI JSON");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].last_event_id, "e457");
        assert_eq!(items[0].bot_name, "maltese-dev-3");
        assert_eq!(items[0].chat_id, "chat-1");
        let value = serde_json::to_value(&items[0]).expect("序列化");
        assert!(value.get("description").is_none());
        assert!(value.get("doneMeans").is_none());
        assert!(value.get("chatBody").is_none());
    }

    #[test]
    fn desktop_summary_only_carries_count() {
        let snapshot = OrcaApprovalsSnapshot {
            mode: MODE_SQLITE.to_string(),
            count: 2,
            checked_at: 42,
            items: vec![sample_item("uid-a", 1, "maltese-dev-3")],
            ..Default::default()
        };
        let summary = desktop_summary(&snapshot);
        let value = serde_json::to_value(&summary).expect("序列化");
        assert_eq!(value["count"], 2);
        assert!(value.get("items").is_none());
        assert!(value.get("title").is_none());
    }

    fn usage_json(session_count: usize, daily: Value) -> String {
        let mut sessions = Vec::new();
        for index in 0..session_count {
            sessions.push(serde_json::json!({
                "sessionId": format!("s-{index}"),
                "primaryModel": "gpt-6.2-sol",
                "totalInputTokens": 1000,
                "totalCachedInputTokens": 200,
                "totalOutputTokens": 100,
                "totalReasoningOutputTokens": 10,
                "totalTokens": 1110
            }));
        }
        serde_json::json!({
            "schemaVersion": 7,
            "sessions": sessions,
            "dailyAggregates": daily,
            "scanState": { "lastScanCompletedAt": 1796118066641i64 }
        })
        .to_string()
    }

    #[test]
    fn usage_parses_daily_aggregates_preferentially() {
        let text = usage_json(
            2,
            serde_json::json!([
                { "day": "2026-11-28", "model": "strata", "totalTokens": 11683, "inputTokens": 11653, "cachedInputTokens": 0, "outputTokens": 30, "reasoningOutputTokens": 27 },
                { "day": "2026-11-29", "model": "gpt-6.2-sol", "totalTokens": 219628, "inputTokens": 216881, "cachedInputTokens": 171136, "outputTokens": 2747, "reasoningOutputTokens": 1687 }
            ]),
        );
        let parsed = parse_usage_json(&text).expect("解析用量");
        assert_eq!(parsed.totals_source, "dailyAggregates");
        assert_eq!(parsed.session_count, 2);
        assert_eq!(parsed.totals.total_tokens, 231_311);
        assert_eq!(parsed.totals.cached_input_tokens, 171_136);
        assert_eq!(parsed.by_model.get("strata"), Some(&11_683));
        assert_eq!(parsed.by_model.get("gpt-6.2-sol"), Some(&219_628));
        assert_eq!(parsed.recent_days.len(), 2);
        assert_eq!(parsed.recent_days[0].day, "2026-11-28");
        assert_eq!(parsed.last_scan_completed_at, Some(1_796_118_066_641));
    }

    #[test]
    fn usage_falls_back_to_sessions_when_daily_is_empty() {
        let parsed = parse_usage_json(&usage_json(2, serde_json::json!([]))).expect("解析用量");
        assert_eq!(parsed.totals_source, "sessions");
        assert_eq!(parsed.totals.total_tokens, 2220);
        assert_eq!(parsed.totals.input_tokens, 2000);
        assert_eq!(parsed.by_model.get("gpt-6.2-sol"), Some(&2220));
    }

    #[test]
    fn usage_empty_arrays_report_zero() {
        let dir = temp_dir("usage-empty");
        let path = dir.join(CLAUDE_USAGE_FILE);
        fs::write(&path, usage_json(0, serde_json::json!([]))).expect("写用量文件");
        let mut cache = UsageCache::default();
        let provider = provider_from_file(&path, "claude", "Claude", &mut cache);
        assert_eq!(provider.status, STATUS_EMPTY);
        assert_eq!(provider.totals.total_tokens, 0);
        assert!(provider.available);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn usage_malformed_json_degrades_without_panic() {
        let dir = temp_dir("usage-bad");
        let path = dir.join(CODEX_USAGE_FILE);
        fs::write(&path, "{ this is not json").expect("写坏文件");
        let mut cache = UsageCache::default();
        let provider = provider_from_file(&path, "codex", "Codex", &mut cache);
        assert_eq!(provider.status, STATUS_PARSE_ERROR);
        assert_eq!(provider.totals.total_tokens, 0);
        assert!(provider.error.is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn usage_unsupported_schema_returns_zero() {
        let dir = temp_dir("usage-schema");
        let path = dir.join(CODEX_USAGE_FILE);
        fs::write(
            &path,
            serde_json::json!({"schemaVersion": 6, "sessions": [{"totalTokens": 999}]}).to_string(),
        )
        .expect("写旧 schema");
        let mut cache = UsageCache::default();
        let provider = provider_from_file(&path, "codex", "Codex", &mut cache);
        assert_eq!(provider.status, STATUS_UNSUPPORTED_SCHEMA);
        assert_eq!(provider.schema_version, Some(6));
        assert_eq!(provider.totals.total_tokens, 0);
        assert!(provider.error.is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn usage_missing_file_is_missing() {
        let dir = temp_dir("usage-missing");
        let path = dir.join(CODEX_USAGE_FILE);
        let mut cache = UsageCache::default();
        let provider = provider_from_file(&path, "codex", "Codex", &mut cache);
        assert_eq!(provider.status, STATUS_MISSING);
        assert!(!provider.available);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn usage_cache_hits_and_detects_changes() {
        let dir = temp_dir("usage-cache");
        let path = dir.join(CODEX_USAGE_FILE);
        fs::write(&path, usage_json(1, serde_json::json!([]))).expect("写用量");
        let mut cache = UsageCache::default();
        let first = provider_from_file(&path, "codex", "Codex", &mut cache);
        assert!(!first.cache_hit);
        assert_eq!(first.totals.total_tokens, 1110);

        let second = provider_from_file(&path, "codex", "Codex", &mut cache);
        assert!(second.cache_hit, "签名没变要命中缓存");

        // 文件变化（长度不同，签名一定变化）→ 重新解析
        let text = usage_json(
            1,
            serde_json::json!([{ "day": "2026-12-01", "model": "strata", "totalTokens": 5000 }]),
        );
        fs::write(&path, text).expect("改写用量");
        let third = provider_from_file(&path, "codex", "Codex", &mut cache);
        assert!(!third.cache_hit);
        assert_eq!(third.totals.total_tokens, 5000);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn usage_snapshot_declares_scope_and_never_merges_with_local() {
        let dir = temp_dir("usage-snapshot");
        let paths = OrcaPaths {
            app_dir: dir.clone(),
        };
        fs::write(paths.codex_usage(), usage_json(1, serde_json::json!([]))).expect("写 codex");
        fs::write(paths.claude_usage(), usage_json(0, serde_json::json!([]))).expect("写 claude");
        let mut state = MonitorState::default();
        let snapshot = usage_snapshot(&mut state, Some(&paths), 1_800_000_000_000);
        assert_eq!(snapshot.mode, STATUS_OK);
        assert_eq!(snapshot.providers.len(), 2);
        assert_eq!(snapshot.providers[0].provider, "codex");
        assert_eq!(snapshot.providers[1].provider, "claude");
        assert_eq!(snapshot.providers[1].totals.total_tokens, 0, "Claude 空数组返回 0");
        assert!(!snapshot.merged_with_local);
        assert!(snapshot.scope_note.contains("不"));
        assert!(snapshot.uncovered_note.contains("未覆盖"));
        assert_eq!(snapshot.covered_models, vec!["codex", "claude"]);
        let value = serde_json::to_value(&snapshot).expect("序列化");
        assert_eq!(value["mergedWithLocal"], false);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn usage_snapshot_without_appdata_is_not_installed() {
        let mut state = MonitorState::default();
        let snapshot = usage_snapshot(&mut state, None, 1_800_000_000_000);
        assert_eq!(snapshot.mode, MODE_NOT_INSTALLED);
        assert!(snapshot.providers.is_empty());
        assert!(snapshot.detail.is_some());
    }

    #[test]
    fn epoch_ms_tolerates_seconds_and_millis() {
        assert_eq!(to_epoch_ms(1_796_118_066), 1_796_118_066_000);
        assert_eq!(to_epoch_ms(1_796_118_066_641), 1_796_118_066_641);
        assert!(!is_snoozed_until(None, 1_800_000_000_000));
        assert!(!is_snoozed_until(Some(0), 1_800_000_000_000));
        assert!(is_snoozed_until(Some(1_800_000_060_000), 1_800_000_000_000));
        assert!(!is_snoozed_until(Some(1_799_999_940_000), 1_800_000_000_000));
    }

    #[test]
    fn usage_reuses_cached_value_when_scan_timestamp_is_unchanged() {
        let dir = temp_dir("usage-reuse");
        let path = dir.join(CODEX_USAGE_FILE);
        let text = usage_json(1, serde_json::json!([]));
        let mut base = OrcaUsageProvider::empty("codex", "Codex", CODEX_USAGE_FILE);
        base.available = true;
        let mut cache = UsageCache::default();
        let first = parse_provider_text(
            &path,
            &text,
            (1, text.len() as u64),
            base.clone(),
            &mut cache,
        );
        assert!(!first.cache_hit);
        // 文件签名变了（模拟仅 mtime 变化），但 lastScanCompletedAt 与总量未变 → 复用缓存
        let second = parse_provider_text(&path, &text, (2, text.len() as u64), base, &mut cache);
        assert!(second.cache_hit);
        assert_eq!(second.totals.total_tokens, first.totals.total_tokens);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    #[ignore = "需要本机 Orca 在线时才跑"]
    fn live_smoke_reads_real_orca_db() {
        let Some(paths) = OrcaPaths::detect() else {
            return;
        };
        if !paths.items_db().is_file() {
            return;
        }
        let items = read_sqlite_items(&paths.items_db(), now_ms() as i64);
        assert!(items.is_ok(), "真实库只读读取失败: {items:?}");
    }
}
