//! T-46：可审计日志（append-only JSONL + 哈希链 + 轮转 + 脱敏）。
//!
//! 落盘位置：`<data_root>\agent-audit\audit-YYYYMMDD[-N].jsonl`。只记工具元数据。
//! 决策、结果与耗时。**绝不落盘** prompt、回复正文、文件内容、`rawInput` 原文。
//! token（`sk-*` / Bearer / JWT / `password=`）与完整用户目录。
//!
//! 自保护：`agent-audit` 与 `agent-permissions.json` 由 `agent_permission` 判定为
//! 受保护路径，任何档位（含全部）都拒绝写入/删除；审计不可写时非严格档本轮退回严格。
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

use crate::{
    agent_permission::{AgentTier, AUDIT_DIR_NAME},
    agent_tools::{redact_secrets, sanitize_text, short_hash},
};

pub const AUDIT_SCHEMA_VERSION: u32 = 1;
pub const MAX_AUDIT_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_AUDIT_TOTAL_BYTES: u64 = 200 * 1024 * 1024;
pub const RETENTION_DAYS: i64 = 30;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuditRecord {
    pub v: u32,
    pub id: String,
    pub ts: String,
    pub seq: u64,
    pub event: String,
    pub backend: String,
    pub cli_id: String,
    pub tier: AgentTier,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locations: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_flags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_tier: Option<AgentTier>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_tier: Option<AgentTier>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_confirm: Option<String>,
    pub prev: String,
    pub hash: String,
}

impl AuditRecord {
    fn compute_hash(&self) -> String {
        let mut copy = self.clone();
        copy.hash.clear();
        let payload = serde_json::to_string(&copy).unwrap_or_default();
        let mut hasher = Sha256::new();
        hasher.update(self.prev.as_bytes());
        hasher.update(payload.as_bytes());
        hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }
}

#[derive(Clone, Debug, Default)]
struct HeadState {
    file: String,
    seq: u64,
    last_hash: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditStatusView {
    pub dir: String,
    pub files: usize,
    pub records: usize,
    pub size_bytes: u64,
    pub writable: bool,
    pub head_ok: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditVerifyReport {
    pub ok: bool,
    pub files: usize,
    pub records: usize,
    pub head_ok: bool,
    pub broken_at: Option<String>,
    pub detail: String,
}

/// 一次工具事件需要的全部审计上下文（由 `DoubaoGate` 填充）。
pub struct ToolAudit<'a> {
    pub cli_id: &'a str,
    pub backend: &'a str,
    pub tier: AgentTier,
    pub effective_mode: &'a str,
    pub mode_source: &'a str,
    pub session_id: Option<&'a str>,
    pub request_id: Option<&'a str>,
    pub tool_call_id: &'a str,
    pub tool_name: &'a str,
    pub kind: &'a str,
    pub locations: &'a [String],
    pub args_summary: &'a str,
    pub args_hash: &'a str,
    pub decision: &'a str,
    pub reason_code: &'a str,
    pub result: &'a str,
    pub duration_ms: Option<u64>,
    pub risk_flags: &'a [&'a str],
    pub user_confirm: Option<&'a str>,
}

pub struct ModeAudit<'a> {
    pub cli_id: &'a str,
    pub backend: &'a str,
    pub tier: AgentTier,
    pub effective_mode: &'a str,
    pub mode_source: &'a str,
    pub session_id: Option<&'a str>,
    pub request_id: Option<&'a str>,
}

/// Computer-use audit accepts no user-controlled strings, URLs, hashes or paths.
#[derive(Clone, Copy, Debug)]
pub enum ComputerAuditAction {
    Session, Navigate, Screenshot, ReadPage, Click, Drag, Scroll, InsertText, Key, Wait, Stop,
}

impl ComputerAuditAction {
    fn code(self) -> &'static str {
        match self {
            Self::Session => "session", Self::Navigate => "navigate", Self::Screenshot => "screenshot",
            Self::ReadPage => "read_page", Self::Click => "click", Self::Drag => "drag",
            Self::Scroll => "scroll", Self::InsertText => "insert_text", Self::Key => "key",
            Self::Wait => "wait", Self::Stop => "stop",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum ComputerAuditResult { Allowed, Denied, Completed, Failed, Stopped }

impl ComputerAuditResult {
    fn code(self) -> &'static str {
        match self {
            Self::Allowed => "allowed", Self::Denied => "denied", Self::Completed => "completed",
            Self::Failed => "failed", Self::Stopped => "stopped",
        }
    }
}

pub struct AuditWriter {
    dir: PathBuf,
    max_bytes: u64,
    max_total_bytes: u64,
    retention_days: i64,
    head: HeadState,
}

impl AuditWriter {
    pub fn write_computer_event(&mut self, action: ComputerAuditAction, result: ComputerAuditResult) -> Result<(), String> {
        let mut record = self.base_record("computer_use", "computer_use", "computer_use", AgentTier::All, "restricted", "host");
        record.kind = Some(action.code().to_string());
        record.result = Some(result.code().to_string());
        self.append(record)
    }
    pub fn new(dir: PathBuf) -> Result<Self, String> {
        Self::with_limits(dir, MAX_AUDIT_BYTES, RETENTION_DAYS, MAX_AUDIT_TOTAL_BYTES)
    }

    pub fn with_limits(
        dir: PathBuf,
        max_bytes: u64,
        retention_days: i64,
        max_total_bytes: u64,
    ) -> Result<Self, String> {
        fs::create_dir_all(&dir).map_err(|error| format!("无法创建审计目录：{error}"))?;
        let mut writer = Self {
            dir,
            max_bytes,
            max_total_bytes,
            retention_days,
            head: HeadState::default(),
        };
        writer.load_head();
        writer.cleanup();
        Ok(writer)
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn head_path(&self) -> PathBuf {
        self.dir.join("audit-head.json")
    }

    fn load_head(&mut self) {
        if let Ok(text) = fs::read_to_string(self.head_path()) {
            if let Ok(value) = serde_json::from_str::<Value>(&text) {
                let file = value.get("file").and_then(Value::as_str).unwrap_or("");
                if !file.is_empty() && self.dir.join(file).is_file() {
                    self.head = HeadState {
                        file: file.to_string(),
                        seq: value.get("seq").and_then(Value::as_u64).unwrap_or(0),
                        last_hash: value
                            .get("lastHash")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    };
                    return;
                }
            }
        }
        // head 缺失/损坏：从最新分片最后一行恢复，避免重新从 seq=1 覆盖链。
        let files = self.list_files();
        let Some(last) = files.last() else {
            self.head = HeadState {
                file: format!("audit-{}.jsonl", today_compact()),
                seq: 0,
                last_hash: String::new(),
            };
            return;
        };
        self.head.file = last
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        if let Ok(text) = fs::read_to_string(last) {
            if let Some(line) = text.lines().rev().find(|line| !line.trim().is_empty()) {
                if let Ok(record) = serde_json::from_str::<AuditRecord>(line) {
                    self.head.seq = record.seq;
                    self.head.last_hash = record.hash;
                }
            }
        }
    }

    fn save_head(&self) -> Result<(), String> {
        let payload = json!({
            "file": self.head.file,
            "seq": self.head.seq,
            "lastHash": self.head.last_hash,
        });
        let tmp = self.dir.join("audit-head.json.tmp");
        fs::write(
            &tmp,
            serde_json::to_vec_pretty(&payload).unwrap_or_default(),
        )
        .map_err(|error| format!("无法写入审计链头：{error}"))?;
        let target = self.head_path();
        let old = self.dir.join("audit-head.json.old");
        if target.is_file() {
            let _ = fs::copy(&target, &old);
        }
        let _ = fs::remove_file(&target);
        fs::rename(&tmp, &target).map_err(|error| format!("无法更新审计链头：{error}"))
    }

    fn list_files(&self) -> Vec<PathBuf> {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.is_file()
                    && path
                        .file_name()
                        .map(|name| {
                            let name = name.to_string_lossy();
                            name.starts_with("audit-") && name.ends_with(".jsonl")
                        })
                        .unwrap_or(false)
            })
            .collect();
        files.sort_by_key(|path| {
            let name = path
                .file_name()
                .map(|value| value.to_string_lossy().to_string())
                .unwrap_or_default();
            let stem = name
                .trim_start_matches("audit-")
                .trim_end_matches(".jsonl");
            match stem.split_once('-') {
                Some((date, index)) => (
                    date.to_string(),
                    index.parse::<u32>().unwrap_or(0),
                ),
                None => (stem.to_string(), 0),
            }
        });
        files
    }

    fn cleanup(&mut self) {
        let files = self.list_files();
        let today = days_from_civil(local_date_parts());
        let mut total: u64 = files
            .iter()
            .filter_map(|path| fs::metadata(path).ok().map(|meta| meta.len()))
            .sum();
        for path in files {
            let date = path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .and_then(|name| file_date_days(&name))
                .unwrap_or(today);
            let stale = self.retention_days > 0 && today.saturating_sub(date) > self.retention_days;
            let oversized = self.max_total_bytes > 0 && total > self.max_total_bytes;
            if stale || oversized {
                if let Ok(meta) = fs::metadata(&path) {
                    total = total.saturating_sub(meta.len());
                }
                let _ = fs::remove_file(&path);
            }
        }
    }

    fn rotate_if_needed(&mut self) -> Result<(), String> {
        let date = today_compact();
        let base = format!("audit-{date}.jsonl");
        let current = self.dir.join(&self.head.file);
        let size = fs::metadata(&current).map(|meta| meta.len()).unwrap_or(0);
        let same_day = self.head.file.starts_with(&format!("audit-{date}"));
        if same_day && size < self.max_bytes {
            return Ok(());
        }
        let mut index = 0u32;
        let next_name = loop {
            let name = if index == 0 {
                base.clone()
            } else {
                format!("audit-{date}-{index}.jsonl")
            };
            let path = self.dir.join(&name);
            let len = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
            // 只追加当前分片（同一天且未满）或新建空分片；绝不再往已有旧分片尾部写，
            // 否则 seq/prev 会从新链起点插到旧记录后面，造成断链。
            if !path.exists() || len == 0 {
                break name;
            }
            index += 1;
        };
        self.head.file = next_name;
        self.head.seq = 0;
        self.head.last_hash = String::new();
        let _ = self.save_head();
        Ok(())
    }

    fn append(&mut self, mut record: AuditRecord) -> Result<(), String> {
        self.rotate_if_needed()?;
        let next_seq = self.head.seq + 1;
        record.v = AUDIT_SCHEMA_VERSION;
        record.seq = next_seq;
        record.prev = self.head.last_hash.clone();
        record.hash = String::new();
        record.hash = record.compute_hash();
        let path = self.dir.join(&self.head.file);
        let line = serde_json::to_string(&record)
            .map_err(|error| format!("无法序列化审计记录：{error}"))?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|error| format!("无法打开审计文件：{error}"))?;
        file.write_all(line.as_bytes())
            .and_then(|_| file.write_all(b"\n"))
            .and_then(|_| file.flush())
            .map_err(|error| format!("无法写入审计记录：{error}"))?;
        self.head.seq = next_seq;
        self.head.last_hash = record.hash;
        self.save_head()
    }

    fn base_record(
        &self,
        event: &str,
        cli_id: &str,
        backend: &str,
        tier: AgentTier,
        effective_mode: &str,
        mode_source: &str,
    ) -> AuditRecord {
        AuditRecord {
            v: AUDIT_SCHEMA_VERSION,
            id: event_id(),
            ts: rfc3339_local(SystemTime::now()),
            seq: 0,
            event: event.to_string(),
            backend: backend.to_string(),
            cli_id: cli_id.to_string(),
            tier,
            effective_mode: Some(effective_mode.to_string()),
            mode_source: Some(mode_source.to_string()),
            session_id: None,
            request_id: None,
            tool_call_id: None,
            tool_name: None,
            kind: None,
            locations: None,
            path_hash: None,
            args_summary: None,
            args_hash: None,
            decision: None,
            reason_code: None,
            result: None,
            duration_ms: None,
            risk_flags: None,
            old_tier: None,
            new_tier: None,
            user_confirm: None,
            prev: String::new(),
            hash: String::new(),
        }
    }

    pub fn write_tool_event(&mut self, event: &str, audit: &ToolAudit<'_>) -> Result<(), String> {
        let mut record = self.base_record(
            event,
            audit.cli_id,
            audit.backend,
            audit.tier,
            audit.effective_mode,
            audit.mode_source,
        );
        record.session_id = audit.session_id.map(short_session);
        record.request_id = audit.request_id.map(str::to_string);
        record.tool_call_id = Some(audit.tool_call_id.to_string());
        record.tool_name = Some(sanitize_text(&redact_secrets(audit.tool_name), 80));
        record.kind = Some(audit.kind.to_string());
        if !audit.locations.is_empty() {
            record.locations = Some(
                audit
                    .locations
                    .iter()
                    .take(5)
                    .map(|value| sanitize_text(value, 160))
                    .collect(),
            );
            record.path_hash = Some(short_hash(&audit.locations.join("\n"), 12));
        }
        record.args_summary = Some(sanitize_text(&redact_secrets(audit.args_summary), 160));
        record.args_hash = Some(audit.args_hash.to_string());
        record.decision = Some(audit.decision.to_string());
        record.reason_code = Some(audit.reason_code.to_string());
        record.result = Some(audit.result.to_string());
        record.duration_ms = audit.duration_ms;
        if !audit.risk_flags.is_empty() {
            record.risk_flags = Some(audit.risk_flags.iter().map(|value| value.to_string()).collect());
        }
        record.user_confirm = audit.user_confirm.map(str::to_string);
        self.append(record)
    }

    pub fn write_mode_changed(
        &mut self,
        audit: &ModeAudit<'_>,
        mode: &str,
        allowed: bool,
        reason: &str,
    ) -> Result<(), String> {
        let mut record = self.base_record(
            "mode_changed",
            audit.cli_id,
            audit.backend,
            audit.tier,
            audit.effective_mode,
            audit.mode_source,
        );
        record.session_id = audit.session_id.map(short_session);
        record.request_id = audit.request_id.map(str::to_string);
        record.decision = Some(if allowed { "allow" } else { "deny" }.to_string());
        record.reason_code = Some(reason.to_string());
        record.kind = Some(sanitize_text(mode, 40));
        record.result = Some(if allowed { "observed" } else { "killed" }.to_string());
        self.append(record)
    }

    pub fn write_tier_changed(
        &mut self,
        cli_id: &str,
        old: AgentTier,
        new: AgentTier,
        token_hash: Option<&str>,
    ) -> Result<(), String> {
        let mut record = self.base_record("tier_changed", cli_id, "doubao", new, "unknown", "tier_change");
        record.old_tier = Some(old);
        record.new_tier = Some(new);
        record.decision = Some("allow".to_string());
        record.reason_code = Some("user_confirmed".to_string());
        record.user_confirm = token_hash.map(str::to_string);
        self.append(record)
    }

    pub fn write_audit_event(&mut self, event: &str, detail: &str) -> Result<(), String> {
        let mut record = self.base_record(event, "system", "system", AgentTier::Strict, "unknown", "system");
        record.reason_code = Some(sanitize_text(detail, 80));
        self.append(record)
    }
}

fn short_session(value: &str) -> String {
    value.chars().take(8).collect()
}

fn event_id() -> String {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let counter = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    format!("evt-{nanos:x}-{counter:x}")
}

fn today_compact() -> String {
    let (year, month, day) = local_date_parts();
    format!("{year:04}{month:02}{day:02}")
}

fn file_date_days(name: &str) -> Option<i64> {
    let rest = name.strip_prefix("audit-")?;
    let digits: String = rest.chars().take_while(|ch| ch.is_ascii_digit()).collect();
    if digits.len() != 8 {
        return None;
    }
    let year = digits[0..4].parse::<i64>().ok()?;
    let month = digits[4..6].parse::<i64>().ok()?;
    let day = digits[6..8].parse::<i64>().ok()?;
    Some(days_from_civil((year, month as u32, day as u32)))
}

fn days_from_civil((year, month, day): (i64, u32, u32)) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month as i64 - 3 } else { month as i64 + 9 };
    let doy = (153 * mp + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn local_date_parts() -> (i64, u32, u32) {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
        + 8 * 3600;
    civil_from_days(seconds.div_euclid(86400))
}

fn rfc3339_local(now: SystemTime) -> String {
    let seconds = now
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
        + 8 * 3600;
    let days = seconds.div_euclid(86400);
    let rem = seconds.rem_euclid(86400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}+08:00",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Howard Hinnant 的 civil_from_days（无第三方日期依赖）。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

fn global_writer() -> &'static Mutex<Option<AuditWriter>> {
    static WRITER: OnceLock<Mutex<Option<AuditWriter>>> = OnceLock::new();
    WRITER.get_or_init(|| Mutex::new(None))
}

fn audit_dir() -> PathBuf {
    crate::paths::data_root().join(AUDIT_DIR_NAME)
}

fn with_writer<T>(action: impl FnOnce(&mut AuditWriter) -> Result<T, String>) -> Result<T, String> {
    let mut guard = global_writer()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.is_none() {
        *guard = Some(AuditWriter::new(audit_dir())?);
    }
    action(guard.as_mut().expect("audit writer initialized"))
}

/// 非严格档开轮前先确认审计可写；失败则本轮回退严格。
pub fn ensure_available() -> Result<(), String> {
    let dir = audit_dir();
    ensure_available_at(&dir)
}

pub fn ensure_available_at(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|error| format!("审计目录不可写：{error}"))?;
    let probe = dir.join(format!("audit-write-probe-{}.tmp", std::process::id()));
    fs::write(&probe, b"probe")
        .map_err(|error| format!("审计目录不可写：{error}"))?;
    let _ = fs::remove_file(&probe);
    Ok(())
}

pub fn record_tool_event(event: &str, audit: &ToolAudit<'_>) -> Result<(), String> {
    with_writer(|writer| writer.write_tool_event(event, audit))
}

pub fn record_computer_event(action: ComputerAuditAction, result: ComputerAuditResult) -> Result<(), String> {
    with_writer(|writer| writer.write_computer_event(action, result))
}

pub fn record_mode_changed(
    audit: &ModeAudit<'_>,
    mode: &str,
    allowed: bool,
    reason: &str,
) -> Result<(), String> {
    with_writer(|writer| writer.write_mode_changed(audit, mode, allowed, reason))
}

pub fn record_read_roots_expanded() -> Result<(), String> {
    with_writer(|writer| writer.write_audit_event("read_roots_changed", "expanded"))
}

pub fn record_tier_changed(
    cli_id: &str, old: AgentTier, new: AgentTier, token_hash: Option<&str>,
) -> Result<(), String> {
    with_writer(|writer| writer.write_tier_changed(cli_id, old, new, token_hash))
}

fn sorted_audit_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .file_name()
                    .map(|name| {
                        let name = name.to_string_lossy();
                        name.starts_with("audit-") && name.ends_with(".jsonl")
                    })
                    .unwrap_or(false)
        })
        .collect();
    files.sort_by_key(|path| {
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        let stem = name
            .trim_start_matches("audit-")
            .trim_end_matches(".jsonl");
        match stem.split_once('-') {
            Some((date, index)) => (date.to_string(), index.parse::<u32>().unwrap_or(0)),
            None => (stem.to_string(), 0),
        }
    });
    files
}

fn read_records(dir: &Path) -> Result<Vec<AuditRecord>, String> {
    let files = sorted_audit_files(dir);
    let mut records = Vec::new();
    for path in files {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        for line in text.lines() {
            if line.trim().is_empty() {
                continue;
            }
            if let Ok(record) = serde_json::from_str::<AuditRecord>(line) {
                records.push(record);
            }
        }
    }
    Ok(records)
}

pub fn verify_dir(dir: &Path) -> AuditVerifyReport {
    let files = sorted_audit_files(dir);
    let mut previous_hash: Option<String> = None;
    let mut records = 0usize;
    let mut broken_at = None;
    for (file_index, path) in files.iter().enumerate() {
        let Ok(text) = fs::read_to_string(path) else {
            continue;
        };
        let mut first_non_empty = true;
        let mut last_seq: Option<u64> = None;
        for (index, line) in text.lines().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            records += 1;
            let Ok(record) = serde_json::from_str::<AuditRecord>(line) else {
                broken_at = Some(format!(
                    "{}:{}（JSON 解析失败）",
                    path.file_name().unwrap_or_default().to_string_lossy(),
                    index + 1
                ));
                break;
            };
            let expected_prev = previous_hash.clone().unwrap_or_default();
            // 首分片的第一条非空记录必须是新链起点；轮转后的后续分片允许
            // 从空 prev 重新起链，但若携带 prev 则必须与上一分片链尾一致。
            let prev_ok = if first_non_empty {
                if file_index == 0 {
                    record.prev.is_empty()
                } else {
                    record.prev.is_empty() || record.prev == expected_prev
                }
            } else {
                record.prev == expected_prev
            };
            if !prev_ok {
                broken_at = Some(format!(
                    "{}:{}（prev 断链）",
                    path.file_name().unwrap_or_default().to_string_lossy(),
                    index + 1
                ));
                break;
            }
            if record.compute_hash() != record.hash {
                broken_at = Some(format!(
                    "{}:{}（hash 不匹配）",
                    path.file_name().unwrap_or_default().to_string_lossy(),
                    index + 1
                ));
                break;
            }
            if let Some(prev_seq) = last_seq {
                if record.seq != prev_seq + 1 {
                    broken_at = Some(format!(
                        "{}:{}（seq 不连续）",
                        path.file_name().unwrap_or_default().to_string_lossy(),
                        index + 1
                    ));
                    break;
                }
            }
            last_seq = Some(record.seq);
            first_non_empty = false;
            previous_hash = Some(record.hash);
        }
        if broken_at.is_some() {
            break;
        }
    }
    let head_ok = match fs::read_to_string(dir.join("audit-head.json")) {
        Ok(text) => serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|value| value.get("lastHash").and_then(Value::as_str).map(str::to_string))
            .map(|hash| previous_hash.as_deref() == Some(hash.as_str()))
            .unwrap_or(false),
        Err(_) => previous_hash.is_none(),
    };
    let ok = broken_at.is_none() && head_ok;
    let detail = if ok {
        "哈希链完整。".to_string()
    } else if let Some(position) = broken_at.as_ref() {
        format!("完整性异常：{position}")
    } else {
        "链头与日志不一致，可能有手工修改。".to_string()
    };
    AuditVerifyReport {
        ok,
        files: files.len(),
        records,
        head_ok,
        broken_at,
        detail,
    }
}

pub fn status_for_dir(dir: &Path) -> AuditStatusView {
    let files: Vec<PathBuf> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.is_file()
                        && path
                            .file_name()
                            .map(|name| {
                                let name = name.to_string_lossy();
                                name.starts_with("audit-") && name.ends_with(".jsonl")
                            })
                            .unwrap_or(false)
                })
                .collect()
        })
        .unwrap_or_default();
    let size_bytes = files
        .iter()
        .filter_map(|path| fs::metadata(path).ok().map(|meta| meta.len()))
        .sum();
    let records = read_records(dir).map(|items| items.len()).unwrap_or(0);
    let verify = verify_dir(dir);
    AuditStatusView {
        dir: dir.to_string_lossy().to_string(),
        files: files.len(),
        records,
        size_bytes,
        writable: ensure_available_at(dir).is_ok(),
        head_ok: verify.head_ok,
    }
}

#[tauri::command]
pub fn agent_audit_status() -> AuditStatusView {
    status_for_dir(&audit_dir())
}

#[tauri::command]
pub fn agent_audit_query(
    limit: Option<usize>,
    tier: Option<String>,
    decision: Option<String>,
    date: Option<String>,
) -> Result<Vec<Value>, String> {
    let dir = audit_dir();
    let mut records = read_records(&dir)?;
    if let Some(tier) = tier.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        records.retain(|record| record.tier.as_str() == tier);
    }
    if let Some(decision) = decision
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        records.retain(|record| record.decision.as_deref() == Some(decision));
    }
    if let Some(date) = date.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        let compact = date.replace('-', "");
        records.retain(|record| record.ts.replace('-', "").starts_with(&compact));
    }
    let limit = limit.unwrap_or(200).clamp(1, 2_000);
    if records.len() > limit {
        records = records.split_off(records.len() - limit);
    }
    Ok(records
        .into_iter()
        .map(|record| serde_json::to_value(record).unwrap_or(Value::Null))
        .collect())
}

#[tauri::command]
pub fn agent_audit_verify() -> AuditVerifyReport {
    verify_dir(&audit_dir())
}

#[tauri::command]
pub fn agent_audit_export() -> Result<String, String> {
    let dir = audit_dir();
    let exports = dir.join("exports");
    fs::create_dir_all(&exports).map_err(|error| format!("无法创建导出目录：{error}"))?;
    let (year, month, day) = local_date_parts();
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0)
        + 8 * 3600;
    let name = format!(
        "audit-export-{year:04}{month:02}{day:02}-{:02}{:02}{:02}.jsonl",
        (seconds % 86400) / 3600,
        (seconds % 3600) / 60,
        seconds % 60
    );
    let target = exports.join(name);
    let records = read_records(&dir)?;
    let mut out = String::new();
    for record in records {
        out.push_str(&serde_json::to_string(&record).unwrap_or_default());
        out.push('\n');
    }
    fs::write(&target, out).map_err(|error| format!("无法写入导出文件：{error}"))?;
    let _ = std::process::Command::new("explorer").arg(&exports).spawn();
    Ok(target.to_string_lossy().to_string())
}

/// 二次确认后清空（前端必须传 `confirmed=true`，后端不再弹窗）。
#[tauri::command]
pub fn agent_audit_clear(confirmed: bool) -> Result<(), String> {
    if !confirmed {
        return Err("清空审计日志需要二次确认。".to_string());
    }
    let dir = audit_dir();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let is_log = path
                .file_name()
                .map(|name| {
                    let name = name.to_string_lossy();
                    name.starts_with("audit-") && name.ends_with(".jsonl")
                })
                .unwrap_or(false);
            if is_log || path.file_name().map(|name| name == "audit-head.json").unwrap_or(false) {
                fs::remove_file(&path).map_err(|error| format!("无法删除审计文件：{error}"))?;
            }
        }
    }
    if let Ok(mut guard) = global_writer().lock() {
        *guard = None;
    }
    Ok(())
}

#[cfg(test)]
#[path = "agent_audit/tests.rs"]
mod tests;
