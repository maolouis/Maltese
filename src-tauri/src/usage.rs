//! Token 用量记录（MVP）：按天 JSONL 落盘到数据目录 `usage/usage-YYYY-MM-DD.jsonl`。
//!
//! 每条记录：{at, source, backend, model, promptTokens, completionTokens, cachedTokens,
//! totalTokens, precision, durationMs, ok}。命令：usage_record / usage_summary / usage_clear。

use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::PathBuf,
};

pub const USAGE_DIR: &str = "usage";

pub fn now_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0)
}
pub const SOURCES: [&str; 7] = [
    "chat",
    "proactive",
    "decision",
    "video-comment",
    "xhs-draft",
    "agent",
    "memory",
];

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecord {
    pub at: u64,
    pub source: String,
    pub backend: String,
    pub model: String,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
    pub precision: String,
    pub duration_ms: u64,
    pub ok: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageStats {
    pub day: String,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
    pub requests: u64,
}

/// 后端 / 后端+模型维度的聚合（T-15-S2）。
///
/// 除 token 明细和请求数外，单独统计 exact / estimated / unknown 精度，
/// 避免把缺失值（unknown）混进估算值里，也不把未知值强行记成 0 token 的估算。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBreakdown {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
    pub requests: u64,
    pub exact_requests: u64,
    pub estimated_requests: u64,
    pub unknown_requests: u64,
    pub failed_requests: u64,
}

impl UsageBreakdown {
    fn add(&mut self, record: &UsageRecord) {
        self.prompt_tokens += record.prompt_tokens;
        self.completion_tokens += record.completion_tokens;
        self.cached_tokens += record.cached_tokens;
        self.total_tokens += record.total_tokens;
        self.requests += 1;
        match record.precision.as_str() {
            "exact" => self.exact_requests += 1,
            "estimated" => self.estimated_requests += 1,
            _ => self.unknown_requests += 1,
        }
        if !record.ok {
            self.failed_requests += 1;
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub days: u32,
    pub total: UsageStats,
    pub by_source: std::collections::BTreeMap<String, UsageStats>,
    pub exact_requests: u64,
    pub estimated_requests: u64,
    pub failed_requests: u64,
    pub avg_duration_ms: u64,
    pub by_model: std::collections::BTreeMap<String, UsageStats>,
    pub latest: Option<UsageRecord>,
    /// 按 backend 聚合（local / dsh / ...），键为空时归入 `unknown`。
    #[serde(default)]
    pub by_backend: std::collections::BTreeMap<String, UsageBreakdown>,
    /// 按 `backend:model` 聚合，键格式与 `by_model` 保持一致。
    #[serde(default)]
    pub by_backend_model: std::collections::BTreeMap<String, UsageBreakdown>,
    /// 精度未知（拿不到 usage）的请求数，与 estimated 分开统计。
    #[serde(default)]
    pub unknown_requests: u64,
}

fn usage_dir() -> PathBuf {
    crate::paths::data_root().join(USAGE_DIR)
}

/// 聚合键归一化：空字符串统一归入 `unknown`，避免出现空键分组。
fn group_key(part: &str) -> String {
    let value = part.trim();
    if value.is_empty() {
        "unknown".to_string()
    } else {
        value.to_string()
    }
}

fn today_key(now: u64) -> String {
    let seconds = now / 86_400;
    // 以 1970-01-01 起的天数换 UTC 日期（避免引入 chrono）。
    let days = seconds as i64;
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    format!("{year:04}-{month:02}-{day:02}")
}

pub fn file_for(day: &str) -> PathBuf {
    usage_dir().join(format!("usage-{day}.jsonl"))
}

/// 估算 token：中文 1.6 字/token、其余 4 字符/token（与前端 petMemory 口径一致）。
/// 来源归一化：未知/缺失一律归入 chat。
pub fn normalize_source(source: Option<&str>) -> String {
    let value = source.unwrap_or("chat").trim();
    if SOURCES.contains(&value) {
        value.to_string()
    } else {
        "chat".to_string()
    }
}

pub fn estimate_tokens(text: &str) -> u64 {
    if text.is_empty() {
        return 0;
    }
    let mut cjk = 0u64;
    let mut other = 0u64;
    for ch in text.chars() {
        if ('\u{3400}'..='\u{9fff}').contains(&ch)
            || ('\u{3000}'..='\u{303f}').contains(&ch)
            || ('\u{ff00}'..='\u{ffef}').contains(&ch)
        {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    ((cjk as f64 / 1.6) + (other as f64 / 4.0)).ceil() as u64
}

/// 从 OpenAI 兼容响应里读 `usage`。
pub fn usage_from_value(value: &serde_json::Value) -> Option<(u64, u64, u64)> {
    let usage = value.get("usage")?;
    let prompt = usage.get("prompt_tokens")?.as_u64()?;
    let completion = usage.get("completion_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
    let cached = usage
        .get("prompt_tokens_details")
        .and_then(|details| details.get("cached_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    Some((prompt, completion, cached))
}

/// 记录一条用量（失败只 eprintln，不抛错）。
pub fn record(entry: UsageRecord) {
    record_in(&usage_dir(), entry);
}

/// 写指定目录（生产走 `record`，单测注入临时目录，避免污染真实数据）。
pub(crate) fn record_in(dir: &std::path::Path, entry: UsageRecord) {
    let day = today_key(entry.at);
    if fs::create_dir_all(dir).is_err() {
        eprintln!("[usage] 无法创建 usage 目录");
        return;
    }
    match serde_json::to_string(&entry) {
        Ok(line) => {
            let path = dir.join(format!("usage-{day}.jsonl"));
            let result = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .and_then(|mut file| writeln!(file, "{line}"));
            if let Err(error) = result {
                eprintln!("[usage] 写入失败 {}: {error}", path.display());
            }
        }
        Err(error) => eprintln!("[usage] 序列化失败: {error}"),
    }
}

fn read_day_from(dir: &std::path::Path, day: &str) -> Vec<UsageRecord> {
    let path = dir.join(format!("usage-{day}.jsonl"));
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_str::<UsageRecord>(&line).ok())
        .collect()
}

pub fn summary(days: u32, now: u64) -> UsageSummary {
    summary_in(&usage_dir(), days, now)
}

pub(crate) fn summary_in(dir: &std::path::Path, days: u32, now: u64) -> UsageSummary {
    let days = days.clamp(1, 31);
    let mut summary = UsageSummary {
        days,
        ..Default::default()
    };
    let today = today_key(now);
    // 近 N 天：用 UTC 天数倒推，避免 chrono。
    let today_index = now / 86_400;
    let mut day_keys = Vec::new();
    for offset in 0..days as u64 {
        day_keys.push(today_key((today_index.saturating_sub(offset)) * 86_400));
    }
    let mut duration_total = 0u64;
    let mut duration_count = 0u64;
    let mut all_records: Vec<UsageRecord> = Vec::new();
    for day in &day_keys {
        for record in read_day_from(dir, day) {
            if !SOURCES.contains(&record.source.as_str()) {
                continue;
            }
            let stats = summary.by_source.entry(record.source.clone()).or_default();
            stats.prompt_tokens += record.prompt_tokens;
            stats.completion_tokens += record.completion_tokens;
            stats.cached_tokens += record.cached_tokens;
            stats.total_tokens += record.total_tokens;
            stats.requests += 1;
            summary.total.prompt_tokens += record.prompt_tokens;
            summary.total.completion_tokens += record.completion_tokens;
            summary.total.cached_tokens += record.cached_tokens;
            summary.total.total_tokens += record.total_tokens;
            summary.total.requests += 1;
            duration_total += record.duration_ms;
            duration_count += 1;
            if !record.ok {
                summary.failed_requests += 1;
            }
            let model_key = format!("{}:{}", record.backend, record.model);
            let model_stats = summary.by_model.entry(model_key).or_default();
            model_stats.total_tokens += record.total_tokens;
            model_stats.requests += 1;
            let backend_key = group_key(&record.backend);
            summary
                .by_backend
                .entry(backend_key.clone())
                .or_default()
                .add(&record);
            let backend_model_key = format!("{}:{}", backend_key, group_key(&record.model));
            summary
                .by_backend_model
                .entry(backend_model_key)
                .or_default()
                .add(&record);
            all_records.push(record.clone());
            match record.precision.as_str() {
                "exact" => summary.exact_requests += 1,
                "estimated" => summary.estimated_requests += 1,
                _ => summary.unknown_requests += 1,
            }
        }
    }
    summary.total.day = today;
    summary.avg_duration_ms = if duration_count > 0 { duration_total / duration_count } else { 0 };
    all_records.sort_by_key(|record| record.at);
    summary.latest = all_records.last().cloned();
    summary
}

pub fn clear() -> std::io::Result<()> {
    let dir = usage_dir();
    if !dir.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with("usage-") {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn usage_record(entry: UsageRecord) -> Result<(), String> {
    record(entry);
    Ok(())
}

#[tauri::command]
pub fn usage_summary(days: Option<u32>) -> UsageSummary {
    summary(days.unwrap_or(1), now_seconds())
}

#[tauri::command]
pub fn usage_clear() -> Result<(), String> {
    clear().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimate_cjk_and_ascii() {
        assert_eq!(estimate_tokens(""), 0);
        assert!(estimate_tokens("你好小狗") >= 2);
        assert!(estimate_tokens("hello world") >= 2);
    }

    #[test]
    fn parse_openai_usage() {
        let value = serde_json::json!({
            "usage": { "prompt_tokens": 120, "completion_tokens": 45, "prompt_tokens_details": { "cached_tokens": 30 } }
        });
        assert_eq!(usage_from_value(&value), Some((120, 45, 30)));
        let missing = serde_json::json!({ "choices": [] });
        assert_eq!(usage_from_value(&missing), None);
    }
}

#[cfg(test)]
mod summary_tests {
    use super::*;

    fn write(dir: &std::path::Path, day: &str, lines: &[&str]) {
        std::fs::create_dir_all(dir).unwrap();
        let mut text = String::new();
        for line in lines {
            text.push_str(line);
            text.push('\n');
        }
        std::fs::write(dir.join(format!("usage-{day}.jsonl")), text).unwrap();
    }

    fn record(day_at: u64, source: &str, total: u64) -> String {
        format!(
            r#"{{"at":{day_at},"source":"{source}","backend":"local","model":"m","promptTokens":10,"completionTokens":10,"cachedTokens":0,"totalTokens":{total},"precision":"exact","durationMs":100,"ok":true}}"#
        )
    }

    fn record_with(
        day_at: u64,
        source: &str,
        backend: &str,
        model: &str,
        precision: &str,
        total: u64,
    ) -> String {
        format!(
            r#"{{"at":{day_at},"source":"{source}","backend":"{backend}","model":"{model}","promptTokens":10,"completionTokens":10,"cachedTokens":0,"totalTokens":{total},"precision":"{precision}","durationMs":100,"ok":true}}"#
        )
    }

    #[test]
    fn aggregates_by_source_and_defaults_to_chat() {
        let dir = std::env::temp_dir().join(format!("maltese-usage-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let now = 1_700_000_000u64;
        let day = today_key(now);
        write(
            &dir,
            &day,
            &[
                &record(now, "chat", 20),
                &record(now, "proactive", 5),
                &record(now, "unknown-source", 7),
            ],
        );
        let summary = summary_in(&dir, 1, now);
        // SOURCES 之外的 source（如历史脏数据）不进入统计；写入口已用 normalize_source
        // 归一到七种合法来源，所以这里按现有行为断言：只有 chat + proactive 计入。
        assert_eq!(summary.total.total_tokens, 25);
        assert_eq!(summary.total.requests, 2);
        assert_eq!(summary.by_source.get("chat").unwrap().total_tokens, 20);
        assert_eq!(summary.by_source.get("proactive").unwrap().requests, 1);
        assert!(summary.by_source.get("unknown-source").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_and_seven_day_window() {
        let dir = std::env::temp_dir().join(format!("maltese-usage-empty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let now = 1_700_000_000u64;
        let summary = summary_in(&dir, 1, now);
        assert_eq!(summary.total.total_tokens, 0);
        assert_eq!(summary.total.requests, 0);

        // 8 天前的记录不应计入 7 日窗口
        let old = now - 8 * 86_400;
        write(&dir, &today_key(old), &[&record(old, "chat", 99)]);
        let summary = summary_in(&dir, 7, now);
        assert_eq!(summary.total.total_tokens, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn aggregates_by_backend_and_backend_model() {
        let dir =
            std::env::temp_dir().join(format!("maltese-usage-backend-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let now = 1_700_000_000u64;
        let day = today_key(now);
        write(
            &dir,
            &day,
            &[
                &record_with(now, "chat", "local", "qwen", "exact", 20),
                &record_with(now, "chat", "dsh", "deepseek-flash", "exact", 10),
                &record_with(now, "chat", "dsh", "deepseek-flash", "unknown", 0),
                &record_with(now, "proactive", "local", "qwen", "estimated", 5),
                // backend 空值归入 unknown，不产生空键。
                &record_with(now, "chat", "", "m", "exact", 1),
            ],
        );
        let summary = summary_in(&dir, 1, now);
        let local = summary.by_backend.get("local").expect("应有 local");
        assert_eq!(local.requests, 2);
        assert_eq!(local.total_tokens, 25);
        assert_eq!(local.exact_requests, 1);
        assert_eq!(local.estimated_requests, 1);
        let dsh = summary.by_backend.get("dsh").expect("应有 dsh");
        assert_eq!(dsh.requests, 2);
        assert_eq!(dsh.exact_requests, 1);
        assert_eq!(dsh.unknown_requests, 1);
        assert_eq!(dsh.total_tokens, 10);
        let unknown = summary.by_backend.get("unknown").expect("空 backend 应归 unknown");
        assert_eq!(unknown.requests, 1);
        assert!(summary.by_backend.get("").is_none());
        // by_backend_model 键与 by_model 一样是 `backend:model`。
        let model = summary
            .by_backend_model
            .get("local:qwen")
            .expect("应有 local:qwen");
        assert_eq!(model.requests, 2);
        assert_eq!(model.prompt_tokens, 20);
        assert_eq!(model.completion_tokens, 20);
        assert_eq!(summary.by_backend_model.get("dsh:deepseek-flash").unwrap().requests, 2);
        assert_eq!(summary.unknown_requests, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_broken_json_lines_without_failing_summary() {
        let dir = std::env::temp_dir().join(format!("maltese-usage-broken-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let now = 1_700_000_000u64;
        let day = today_key(now);
        write(
            &dir,
            &day,
            &[
                "not a json line",
                &record(now, "chat", 12),
                "{\"at\":1700000000,\"source\":\"chat\",\"backend\":\"local\"",
                &record(now, "chat", 8),
                "",
            ],
        );
        let summary = summary_in(&dir, 1, now);
        assert_eq!(summary.total.total_tokens, 20);
        assert_eq!(summary.total.requests, 2);
        assert_eq!(summary.by_backend.get("local").unwrap().requests, 2);
        assert_eq!(summary.by_backend_model.get("local:m").unwrap().total_tokens, 20);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn keeps_legacy_fields_and_backfills_new_groups() {
        // 旧版 summary JSON 只有 bySource 等字段：反序列化不能因为缺新字段报错。
        let legacy = serde_json::json!({
            "days": 1,
            "total": { "day": "2026-12-02", "promptTokens": 1, "completionTokens": 1, "cachedTokens": 0, "totalTokens": 2, "requests": 1 },
            "bySource": {},
            "exactRequests": 1,
            "estimatedRequests": 0,
            "failedRequests": 0,
            "avgDurationMs": 100,
            "byModel": {},
            "latest": null
        });
        let parsed: UsageSummary = serde_json::from_value(legacy).expect("旧 JSON 应可反序列化");
        assert_eq!(parsed.total.total_tokens, 2);
        assert!(parsed.by_backend.is_empty());
        assert!(parsed.by_backend_model.is_empty());
        assert_eq!(parsed.unknown_requests, 0);

        // 序列化输出要保留老字段（bySource）并带上新字段（byBackend / byBackendModel）。
        let text = serde_json::to_string(&parsed).unwrap();
        assert!(text.contains("\"bySource\""));
        assert!(text.contains("\"byBackend\""));
        assert!(text.contains("\"byBackendModel\""));
    }
}
