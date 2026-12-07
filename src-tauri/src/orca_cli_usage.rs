//! `orca account list` 的额度解析：只读 status/planType/时间窗/buckets 白名单字段。
//!
//! Antigravity 的顶层 `weekly` 是各模型组的最大值（Claude 用满 100% 时，
//! Gemini 明明只用 21% 也会被顶层显示成 100%），所以必须把 `buckets[]`
//! 解析出来按模型组分别展示。邮箱、accountId、subject、token/凭据一律不进入快照。

use crate::orca_cli_data::{
    truncated_text, OrcaRateBucket, OrcaRateLimit, OrcaRateWindow, OrcaUsage,
};
use serde_json::{Map, Value};

const MAX_ERROR_CHARS: usize = 200;
const MAX_PLAN_CHARS: usize = 60;
const MAX_BUCKET_NAME_CHARS: usize = 80;
const MAX_BUCKET_WINDOW_CHARS: usize = 60;
const MAX_RESET_CHARS: usize = 80;

pub fn parse_rate_limits(result: &Value) -> OrcaUsage {
    let Some(limits) = result.get("rateLimits").and_then(Value::as_object) else {
        return unavailable_usage();
    };
    let mut providers: Vec<OrcaRateLimit> = limits
        .iter()
        .filter_map(|(key, value)| rate_limit_from_json(key, value))
        .collect();

    // 顶层 antigravity 缺失或不可用时，回退到活跃子账号的 rateLimits；
    // 子账号里的 email/accountId/subject 不读，只取额度白名单字段。
    if let Some(account) = active_antigravity_account(limits) {
        apply_antigravity_fallback(&mut providers, account);
    }

    providers.sort_by(|left, right| left.provider.cmp(&right.provider));
    let all_unavailable = providers.iter().all(|provider| provider.status != "ok");
    OrcaUsage {
        providers,
        all_unavailable,
        message: if all_unavailable {
            Some("未登录/额度不可用".to_string())
        } else {
            None
        },
    }
}

fn unavailable_usage() -> OrcaUsage {
    OrcaUsage {
        providers: Vec::new(),
        all_unavailable: true,
        message: Some("未登录/额度不可用".to_string()),
    }
}

fn rate_limit_from_json(fallback_provider: &str, value: &Value) -> Option<OrcaRateLimit> {
    let value = value.as_object()?;
    // `rateLimits` 里还混着配置开关、目标机器和账号容器（布尔/数组/无 status 的对象），
    // 只有真正带 status 或 provider 的条目才是额度。
    if value.get("status").and_then(Value::as_str).is_none()
        && value.get("provider").and_then(Value::as_str).is_none()
    {
        return None;
    }
    let provider = value
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(fallback_provider)
        .to_string();
    Some(OrcaRateLimit {
        provider,
        status: value
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unavailable")
            .to_string(),
        error: private_text(value.get("error"), MAX_ERROR_CHARS),
        plan_type: truncated_text(value.get("planType"), MAX_PLAN_CHARS),
        updated_at: value.get("updatedAt").and_then(Value::as_i64),
        session: parse_rate_window(value.get("session")),
        weekly: parse_rate_window(value.get("weekly")),
        monthly: parse_rate_window(value.get("monthly")),
        buckets: parse_rate_buckets(value.get("buckets")),
    })
}

/// 活跃 Antigravity 账号回退：优先 active，其次 updatedAt 更新的可用额度。
/// 只在 `rateLimits.antigravityAccounts[]` 找，绝不把整个账号对象带进快照。
fn active_antigravity_account(limits: &Map<String, Value>) -> Option<OrcaRateLimit> {
    let accounts = limits.get("antigravityAccounts")?.as_array()?;
    let mut best: Option<(bool, i64, OrcaRateLimit)> = None;
    for account in accounts {
        let active = account
            .get("active")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let Some(rate) = account.get("rateLimits") else {
            continue;
        };
        let Some(mut limit) = rate_limit_from_json("antigravity", rate) else {
            continue;
        };
        if limit.status != "ok" {
            continue;
        }
        limit.provider = "antigravity".to_string();
        let updated = limit.updated_at.unwrap_or(0);
        let replace = match &best {
            None => true,
            Some((best_active, best_updated, _)) => {
                (active, updated) > (*best_active, *best_updated)
            }
        };
        if replace {
            best = Some((active, updated, limit));
        }
    }
    best.map(|(_, _, limit)| limit)
}

fn apply_antigravity_fallback(providers: &mut Vec<OrcaRateLimit>, account: OrcaRateLimit) {
    match providers
        .iter_mut()
        .find(|provider| provider.provider == "antigravity")
    {
        Some(existing) => {
            if existing.status != "ok" {
                *existing = account;
                return;
            }
            // 顶层可用但没带 buckets（旧版本 CLI）时，用账号里的明细补齐；
            // 顶层已经带 buckets 时保持顶层，避免同一份额度被重复计数。
            if existing.buckets.is_empty() {
                existing.buckets = account.buckets;
            }
            if existing.plan_type.is_none() {
                existing.plan_type = account.plan_type;
            }
        }
        None => providers.push(account),
    }
}

fn parse_rate_window(value: Option<&Value>) -> Option<OrcaRateWindow> {
    let value = value?.as_object()?;
    Some(OrcaRateWindow {
        used_percent: value.get("usedPercent").and_then(Value::as_f64),
        window_minutes: value.get("windowMinutes").and_then(Value::as_i64),
        resets_at: value.get("resetsAt").and_then(Value::as_i64),
        reset_description: private_text(value.get("resetDescription"), MAX_RESET_CHARS),
    })
}

fn parse_rate_buckets(value: Option<&Value>) -> Vec<OrcaRateBucket> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let item = item.as_object()?;
            let name = truncated_text(item.get("name"), MAX_BUCKET_NAME_CHARS).unwrap_or_default();
            if name.trim().is_empty() {
                return None;
            }
            Some(OrcaRateBucket {
                name,
                group: truncated_text(item.get("group"), MAX_BUCKET_NAME_CHARS)
                    .filter(|text| !text.trim().is_empty()),
                window_name: truncated_text(item.get("windowName"), MAX_BUCKET_WINDOW_CHARS),
                used_percent: item.get("usedPercent").and_then(Value::as_f64),
                window_minutes: item.get("windowMinutes").and_then(Value::as_i64),
                resets_at: item.get("resetsAt").and_then(Value::as_i64),
                reset_description: private_text(item.get("resetDescription"), MAX_RESET_CHARS),
            })
        })
        .collect()
}

fn private_text(value: Option<&Value>, limit: usize) -> Option<String> {
    truncated_text(value, limit).map(|text| redact_sensitive(&text))
}

/// CLI 的错误文案偶尔会带登录邮箱或账号 ID；展示前统一抹成 `[已隐藏]`，
/// 让快照、界面和日志都拿不到隐私值。
fn redact_sensitive(text: &str) -> String {
    text.split_whitespace()
        .map(|token| {
            if token_looks_private(token) {
                "[已隐藏]"
            } else {
                token
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn token_looks_private(token: &str) -> bool {
    if token.contains('@') {
        return true;
    }
    let lower = token.to_ascii_lowercase();
    if lower.starts_with("token=")
        || lower.starts_with("bearer")
        || lower.starts_with("accountid")
        || lower.starts_with("account_id")
        || lower.starts_with("subject=")
    {
        return true;
    }
    let trimmed = token.trim_matches(|ch: char| !ch.is_ascii_alphanumeric() && ch != '-');
    is_uuid_like(trimmed)
}

fn is_uuid_like(token: &str) -> bool {
    let bytes = token.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(index, byte)| {
        if matches!(index, 8 | 13 | 18 | 23) {
            *byte == b'-'
        } else {
            byte.is_ascii_hexdigit()
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn antigravity_buckets() -> Value {
        json!([
            {
                "name": "Gemini Models · Weekly",
                "group": "Gemini Models",
                "windowName": "Weekly Limit Remaining",
                "usedPercent": 21,
                "windowMinutes": 10080,
                "resetsAt": 1797141148000_i64,
                "resetDescription": null
            },
            {
                "name": "Gemini Models · Five Hour",
                "group": "Gemini Models",
                "windowName": "Five Hour Limit Remaining",
                "usedPercent": 38,
                "windowMinutes": 300,
                "resetsAt": 1796627675000_i64,
                "resetDescription": null
            },
            {
                "name": "Claude and GPT models",
                "group": "Claude and GPT models",
                "windowName": "Weekly Limit Remaining",
                "usedPercent": 100,
                "windowMinutes": 10080,
                "resetsAt": 1796968557000_i64,
                "resetDescription": null
            }
        ])
    }

    fn find<'a>(usage: &'a OrcaUsage, provider: &str) -> &'a OrcaRateLimit {
        usage
            .providers
            .iter()
            .find(|item| item.provider == provider)
            .unwrap_or_else(|| panic!("missing provider {provider}"))
    }

    #[test]
    fn antigravity_buckets_keep_each_model_group_separate() {
        let value = json!({
            "rateLimits": {
                "antigravity": {
                    "provider": "antigravity",
                    "status": "ok",
                    "session": {"usedPercent": 38, "windowMinutes": 300, "resetsAt": 1796627675000_i64, "resetDescription": null},
                    // 顶层 weekly 会被 Claude 的 100% 拉满，不能当成 Gemini 的用量。
                    "weekly": {"usedPercent": 100, "windowMinutes": 10080, "resetsAt": 1796968557000_i64, "resetDescription": null},
                    "buckets": antigravity_buckets(),
                    "updatedAt": 1796621913915_i64
                }
            }
        });
        let usage = parse_rate_limits(&value);
        let antigravity = find(&usage, "antigravity");
        assert_eq!(antigravity.status, "ok");
        assert_eq!(antigravity.weekly.as_ref().and_then(|item| item.used_percent), Some(100.0));
        assert_eq!(antigravity.buckets.len(), 3);

        let gemini_weekly = &antigravity.buckets[0];
        assert_eq!(gemini_weekly.name, "Gemini Models · Weekly");
        assert_eq!(gemini_weekly.group.as_deref(), Some("Gemini Models"));
        assert_eq!(gemini_weekly.used_percent, Some(21.0));
        assert_eq!(gemini_weekly.window_minutes, Some(10080));
        assert_eq!(gemini_weekly.resets_at, Some(1797141148000));

        let gemini_five_hour = &antigravity.buckets[1];
        assert_eq!(gemini_five_hour.used_percent, Some(38.0));
        assert_eq!(gemini_five_hour.window_minutes, Some(300));

        let claude = &antigravity.buckets[2];
        assert_eq!(claude.used_percent, Some(100.0));
        assert!(!usage.all_unavailable);
    }

    #[test]
    fn missing_or_empty_buckets_stay_compatible() {
        let value = json!({
            "rateLimits": {
                "codex": {
                    "provider": "codex",
                    "status": "ok",
                    "session": {"usedPercent": 0, "windowMinutes": 300}
                },
                "claude": {"provider": "claude", "status": "unavailable", "buckets": []}
            }
        });
        let usage = parse_rate_limits(&value);
        assert_eq!(usage.providers.len(), 2);
        assert!(usage
            .providers
            .iter()
            .all(|provider| provider.buckets.is_empty()));

        let serialized = serde_json::to_string(&usage).unwrap();
        assert!(serialized.contains("\"buckets\":[]"));
    }

    #[test]
    fn antigravity_accounts_are_a_fallback_without_private_fields() {
        let account_id = "7d632b05-dc58-4e72-874b-bdf910b0c8d2";
        let email = "miles.luogz@example.com";
        let value = json!({
            "rateLimits": {
                "codex": {
                    "provider": "codex",
                    "status": "unavailable",
                    "error": "Signed in as miles.luogz@example.com"
                },
                "antigravityAccounts": [
                    {
                        "accountId": account_id,
                        "email": email,
                        "active": true,
                        "rateLimits": {
                            "provider": "antigravity",
                            "status": "ok",
                            "planType": "consumer",
                            "buckets": antigravity_buckets(),
                            "updatedAt": 100,
                            "usageMetadata": {
                                "account": {"id": account_id, "email": email}
                            }
                        }
                    }
                ]
            }
        });

        let usage = parse_rate_limits(&value);
        assert_eq!(usage.providers.len(), 2);
        let antigravity = find(&usage, "antigravity");
        assert_eq!(antigravity.status, "ok");
        assert_eq!(antigravity.buckets.len(), 3);
        assert!(!usage.all_unavailable);

        let serialized = serde_json::to_string(&usage).unwrap();
        assert!(!serialized.contains(email), "email leaked: {serialized}");
        assert!(!serialized.contains(account_id), "account id leaked: {serialized}");
        assert!(!serialized.contains("accountId"));
        assert!(!serialized.contains("subject"));
        assert!(!serialized.contains('@'), "redacted email not applied: {serialized}");
    }

    #[test]
    fn unavailable_top_level_antigravity_falls_back_to_active_account() {
        let value = json!({
            "rateLimits": {
                "antigravity": {
                    "provider": "antigravity",
                    "status": "unavailable",
                    "error": "Antigravity CLI not signed in",
                    "session": null,
                    "weekly": null,
                    "buckets": []
                },
                "antigravityAccounts": [
                    {
                        "accountId": "7d632b05-dc58-4e72-874b-bdf910b0c8d2",
                        "email": "miles.luogz@example.com",
                        "active": false,
                        "rateLimits": {
                            "provider": "antigravity",
                            "status": "unavailable",
                            "error": "expired"
                        }
                    },
                    {
                        "accountId": "11111111-2222-3333-4444-555555555555",
                        "email": "second@example.com",
                        "active": true,
                        "rateLimits": {
                            "provider": "antigravity",
                            "status": "ok",
                            "buckets": antigravity_buckets(),
                            "updatedAt": 200
                        }
                    }
                ]
            }
        });
        let usage = parse_rate_limits(&value);
        assert_eq!(usage.providers.len(), 1);
        let antigravity = find(&usage, "antigravity");
        assert_eq!(antigravity.status, "ok");
        assert_eq!(antigravity.buckets.len(), 3);
    }

    #[test]
    fn healthy_top_level_is_not_duplicated_or_overridden() {
        let value = json!({
            "rateLimits": {
                "antigravity": {
                    "provider": "antigravity",
                    "status": "ok",
                    "planType": "consumer",
                    "buckets": [
                        {"name": "Gemini Models · Weekly", "group": "Gemini Models", "usedPercent": 21, "windowMinutes": 10080}
                    ],
                    "updatedAt": 300
                },
                "antigravityAccounts": [
                    {
                        "accountId": "7d632b05-dc58-4e72-874b-bdf910b0c8d2",
                        "email": "miles.luogz@example.com",
                        "active": true,
                        "rateLimits": {
                            "provider": "antigravity",
                            "status": "ok",
                            "buckets": antigravity_buckets(),
                            "updatedAt": 200
                        }
                    }
                ]
            }
        });
        let usage = parse_rate_limits(&value);
        assert_eq!(
            usage
                .providers
                .iter()
                .filter(|provider| provider.provider == "antigravity")
                .count(),
            1
        );
        let antigravity = find(&usage, "antigravity");
        assert_eq!(antigravity.buckets.len(), 1);
        assert_eq!(antigravity.buckets[0].used_percent, Some(21.0));
    }

    #[test]
    fn non_quota_keys_are_still_filtered_out() {
        let value = json!({
            "rateLimits": {
                "claude": {"status": "unavailable", "error": "No plan"},
                "kimi": {"status": "unavailable"},
                "minimaxCookieConfigured": true,
                "codexTarget": {"runtime": "host", "wslDistro": null},
                "inactiveCodexAccounts": [],
                "antigravityTarget": {"runtime": "host", "wslDistro": null}
            }
        });
        let usage = parse_rate_limits(&value);
        assert_eq!(usage.providers.len(), 2);
        assert!(usage.all_unavailable);
    }
}
