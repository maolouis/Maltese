//! 豆包 CLI 模型清单（`doubao model list --json`）的解析、缓存与降级。
//!
//! T-35 背景：ACP `session/new` 返回的 `configOptions.effort` 是**全局五档**，
//! 但每个模型实际支持的档位不同（实测 GLM 5.4 只有 low/high/max）；`session/load`
//! 则完全不返回 `configOptions`。只有 `model list` 同时给出 id / 名称 / 每个模型的
//! `efforts` 与 `default_effort`，所以模型与强度的校验必须以它为准。
//!
//! 本模块不依赖 Tauri、不自己起进程：调用方把「跑 CLI 的命令」作为闭包传进来，
//! 这样缓存/降级/解析都能在独立测试二进制里验证。

use serde::Serialize;
use serde_json::Value;
use std::{
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::doubao_acp::ModelCapability;

/// 模型清单缓存有效期：3 分钟。设置页和聊天共用一份，用户可手动强制刷新。
pub const MODEL_CACHE_TTL: Duration = Duration::from_secs(180);

/// `doubao_model_catalog` 的返回：永不失败，失败时用 `error` + 过期缓存降级。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogView {
    /// CLI 当前账号可用的模型（可能来自过期缓存）。
    pub models: Vec<ModelCapability>,
    /// 拉取失败的可读原因；成功为 None。
    pub error: Option<String>,
    /// 这次是否直接用缓存、没有重新跑 CLI。
    pub from_cache: bool,
    /// 这次 CLI 调用失败、返回的是过期缓存。
    pub stale: bool,
    /// 快照时间（毫秒时间戳），前端用来显示「几分钟前」。
    pub fetched_at_ms: u64,
}

impl ModelCatalogView {
    fn ok(models: Vec<ModelCapability>, from_cache: bool, fetched_at_ms: u64) -> Self {
        Self {
            models,
            error: None,
            from_cache,
            stale: false,
            fetched_at_ms,
        }
    }

    /// 连 CLI 都找不到时的兜底视图：前端据此提示「留空走 CLI 默认」。
    pub fn unavailable(error: String) -> Self {
        Self {
            models: Vec::new(),
            error: Some(error),
            from_cache: false,
            stale: false,
            fetched_at_ms: now_ms(),
        }
    }
}

#[derive(Clone, Debug)]
struct CachedModels {
    fetched_at: Instant,
    models: Vec<ModelCapability>,
}

fn cache() -> &'static Mutex<Option<CachedModels>> {
    static CACHE: OnceLock<Mutex<Option<CachedModels>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

/// `max_age` 内的缓存视为新鲜；过期缓存仍能作为失败降级用。
pub fn cached_models(max_age: Duration) -> Option<Vec<ModelCapability>> {
    let guard = cache().lock().ok()?;
    let entry = guard.as_ref()?;
    if entry.fetched_at.elapsed() > max_age {
        return None;
    }
    Some(entry.models.clone())
}

fn cached_any() -> Option<Vec<ModelCapability>> {
    let guard = cache().lock().ok()?;
    guard.as_ref().map(|entry| entry.models.clone())
}

fn store(models: Vec<ModelCapability>) {
    if let Ok(mut guard) = cache().lock() {
        *guard = Some(CachedModels {
            fetched_at: Instant::now(),
            models,
        });
    }
}

/// 只给测试用：清掉进程内缓存，避免用例之间互相污染。
#[allow(dead_code)]
pub fn clear_cache() {
    if let Ok(mut guard) = cache().lock() {
        *guard = None;
    }
}

/// 解析 `model list --json` 的输出。日志行（`[cli-chat] ...`）会被跳过；
/// 2.38.4 实测是一行紧凑 JSON，但这里按「完整 JSON 对象」扫描，也能兼容以后改成
/// 多行缩进输出，不至于整块解析失败后静默退化成空清单。
pub fn parse_model_list(output: &str) -> Result<Vec<ModelCapability>, String> {
    let mut models: Vec<ModelCapability> = Vec::new();
    let mut error: Option<String> = None;
    for span in json_object_spans(output) {
        let Ok(value) = serde_json::from_str::<Value>(span) else {
            continue;
        };
        if value.get("is_error").and_then(Value::as_bool) == Some(true) {
            error = Some(event_error_text(&value));
            continue;
        }
        let Some(items) = value.pointer("/result/models").and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let Some(id) = item
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
            else {
                continue;
            };
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| id.clone());
            let efforts = item
                .get("efforts")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let default_effort = item
                .get("default_effort")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let is_default = item
                .get("is_default")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            models.push(ModelCapability {
                id,
                name,
                efforts,
                default_effort,
                is_default,
            });
        }
    }
    if let Some(error) = error {
        return Err(error);
    }
    if models.is_empty() {
        return Err("豆包 CLI 没有返回可用模型（可能还没登录）。".to_string());
    }
    Ok(models)
}

/// 从任意文本里扫出顶层 `{...}` 片段（字符串里的花括号、转义引号都跳过）。
/// `doubao` 的日志前缀（`[cli-chat] `）会在对象前面，不影响切片起点。
fn json_object_spans(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let mut spans = Vec::new();
    let mut start: Option<usize> = None;
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for (index, byte) in bytes.iter().enumerate() {
        let byte = *byte;
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' => {
                if depth == 0 {
                    start = Some(index);
                }
                depth += 1;
            }
            b'}' => {
                if depth > 0 {
                    depth -= 1;
                    if depth == 0 {
                        if let Some(begin) = start.take() {
                            spans.push(&text[begin..=index]);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    spans
}

fn event_error_text(event: &Value) -> String {
    if let Some(errors) = event.get("errors").and_then(Value::as_array) {
        let joined = errors
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("；");
        if !joined.trim().is_empty() {
            return joined;
        }
    }
    for key in ["error", "message"] {
        if let Some(text) = event.get(key).and_then(Value::as_str) {
            if !text.trim().is_empty() {
                return text.trim().to_string();
            }
        }
    }
    "豆包 CLI 读取模型列表失败。".to_string()
}

/// 跑一次 `model list` 并刷新缓存。`run` 由调用方提供（复用带超时的 CLI runner）。
pub fn refresh_models(
    run: &dyn Fn(&[&str]) -> Result<String, String>,
) -> Result<Vec<ModelCapability>, String> {
    let output = run(&["model", "list", "--json"])?;
    let models = parse_model_list(&output)?;
    store(models.clone());
    Ok(models)
}

/// 聊天链路用：能复用新鲜缓存就绝不跑 CLI；`allow_spawn` 时才允许跑一次，失败退回过期缓存。
///
/// 首次会话（`session/new` 自带 configOptions）传 `false`，不让模型列表拖慢首字；
/// 续聊 / 旧版 CLI（没有 configOptions）传 `true`，必须校验后才下发参数。
pub fn models_for_chat(
    allow_spawn: bool,
    run: &dyn Fn(&[&str]) -> Result<String, String>,
) -> Vec<ModelCapability> {
    if let Some(models) = cached_models(MODEL_CACHE_TTL) {
        return models;
    }
    if allow_spawn {
        if let Ok(models) = refresh_models(run) {
            return models;
        }
    }
    cached_any().unwrap_or_default()
}

/// 设置页 / 聊天栏的展示快照：`force` 忽略新鲜缓存重新拉取；失败时保留过期清单。
pub fn catalog_view(
    force: bool,
    run: &dyn Fn(&[&str]) -> Result<String, String>,
) -> ModelCatalogView {
    if !force {
        if let Some(models) = cached_models(MODEL_CACHE_TTL) {
            return ModelCatalogView::ok(models, true, now_ms());
        }
    }
    match refresh_models(run) {
        Ok(models) => ModelCatalogView::ok(models, false, now_ms()),
        Err(error) => {
            let stale = cached_any();
            let has_stale = stale.is_some();
            ModelCatalogView {
                models: stale.unwrap_or_default(),
                error: Some(error),
                from_cache: has_stale,
                stale: has_stale,
                fetched_at_ms: now_ms(),
            }
        }
    }
}
