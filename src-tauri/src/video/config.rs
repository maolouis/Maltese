//! 刷视频插件配置。纯数据 + 校验，不触碰 I/O。

use super::model::Platform;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChannelPriority {
    Auto,
    CdpOnly,
    NoExtension,
}

impl Default for ChannelPriority {
    fn default() -> Self {
        ChannelPriority::Auto
    }
}

fn default_comment_thinking() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoCommentModelConfig {
    /// 当前聊天设置选择的后端：dsh / local / doubao。
    pub backend: String,
    /// OpenAI 兼容本地模型地址；DSH 后端为空。
    #[serde(default)]
    pub base_url: String,
    /// 本地模型名称；DSH 后端为空。
    #[serde(default)]
    pub model: String,
    /// 本地模型 API key。只在内存中使用，不写入视频配置文件。
    #[serde(default)]
    pub api_key: Option<String>,
    /// 生成评论时使用的桌宠角色。
    #[serde(default = "default_comment_character")]
    pub character: String,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    /// 评论生成是否启用深度思考（默认开，质量优先；关掉更快）。
    #[serde(default = "default_comment_thinking")]
    pub thinking: bool,
    #[serde(default)]
    pub temperature: Option<f32>,
    #[serde(default)]
    pub top_p: Option<f32>,
    /// 豆包 CLI 的模型名（UI 显示名，例如 `GLM 5.4`；后端会映射成 ACP 的模型 ID）。
    /// 仅 `backend=doubao` 时使用；空 = 用 CLI 默认模型。
    #[serde(default)]
    pub doubao_model: String,
    /// 豆包 CLI 的推理强度：low / high / max；空 = CLI 默认（low）。
    #[serde(default)]
    pub doubao_effort: String,
}

fn default_comment_character() -> String {
    "xiaobai".to_string()
}

fn default_true() -> bool {
    true
}

/// 旧版 guest/temp 等字段只作为迁移输入，运行时没有免登录分支。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoginMode {
    #[default]
    Required,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct VideoConfig {
    pub provider: Platform,
    #[serde(skip_deserializing)]
    pub login_mode: LoginMode,
    pub max_minutes: u64,
    pub page_interval_seconds: u64,
    pub sample_interval_seconds: u64,
    pub max_items: u32,
    pub daily_deliveries: u32,
    pub channel_priority: ChannelPriority,
    pub model_summary: bool,
    /// 允许小狗在已打开的视频详情页按内容自动发一条评论。
    pub auto_comment: bool,
    /// 仅预演：生成评论但**不真正发送**（默认 true，等用户验收后再关）。
    #[serde(default = "default_true")]
    pub comment_dry_run: bool,
    /// T-62：真实评论前先弹气泡确认，用户点「发布」后才提交；取消/过期/关闭一律不发送（默认 false）。
    #[serde(default)]
    pub comment_confirm: bool,
    pub auto_like: bool,
    pub auto_favorite: bool,
    pub auto_like_daily_limit: u32,
    pub auto_favorite_daily_limit: u32,
    pub keep_profile_on_clear: bool,
}

impl Default for VideoConfig {
    fn default() -> Self {
        Self {
            provider: Platform::Bilibili,
            login_mode: LoginMode::Required,
            max_minutes: 30,
            page_interval_seconds: 45,
            sample_interval_seconds: 2,
            max_items: 200,
            daily_deliveries: 2,
            channel_priority: ChannelPriority::Auto,
            model_summary: true,
            // 自动评论必须由用户在面板里明确打开；打开后默认只预演，避免首次升级直接发出评论。
            auto_comment: false,
            comment_dry_run: true,
            comment_confirm: false,
            auto_like: false,
            auto_favorite: false,
            auto_like_daily_limit: 10,
            auto_favorite_daily_limit: 5,
            keep_profile_on_clear: false,
        }
    }
}

/// 本轮自动实发评论的显式授权确认：必须绑定平台与账号档案。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveCommentConfirmation {
    #[serde(alias = "provider")]
    pub platform: Platform,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub confirmed: bool,
}

/// 前端只传需要改的字段；旧版 `intervalSeconds` 仍映射到翻页间隔。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoConfigPatch {
    pub provider: Option<Platform>,
    pub max_minutes: Option<u64>,
    pub page_interval_seconds: Option<u64>,
    pub interval_seconds: Option<u64>,
    pub sample_interval_seconds: Option<u64>,
    pub max_items: Option<u32>,
    pub daily_deliveries: Option<u32>,
    pub channel_priority: Option<ChannelPriority>,
    pub model_summary: Option<bool>,
    pub auto_comment: Option<bool>,
    pub comment_dry_run: Option<bool>,
    /// T-62：评论前气泡确认；默认关，开启后每条真实评论都必须用户点「发布」。
    pub comment_confirm: Option<bool>,
    /// 本轮开启自动实发时必须附带明确确认，且平台/账号一致；缺确认时强制保持预演。
    #[serde(default)]
    pub live_comment_confirmation: Option<LiveCommentConfirmation>,
    /// 当前聊天模型配置，仅随启动请求传递，不写入 VideoConfig。
    pub comment_model: Option<VideoCommentModelConfig>,
    pub auto_like: Option<bool>,
    pub auto_favorite: Option<bool>,
    pub auto_like_daily_limit: Option<u32>,
    pub auto_favorite_daily_limit: Option<u32>,
    pub keep_profile_on_clear: Option<bool>,
}

/// 判断一次启动请求是否携带与当前平台和账号匹配的有效实发授权。
pub fn patch_grants_live_comment(
    patch: Option<&VideoConfigPatch>,
    effective_config: &VideoConfig,
    platform: Platform,
    account_id: Option<&str>,
) -> bool {
    let Some(patch) = patch else {
        return false;
    };
    if !effective_config.auto_comment || effective_config.comment_dry_run {
        return false;
    }
    if patch.auto_comment != Some(true) || patch.comment_dry_run != Some(false) {
        return false;
    }
    let Some(confirm) = patch.live_comment_confirmation.as_ref() else {
        return false;
    };
    let normalize_account = |value: Option<&str>| {
        value
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
    };
    confirm.confirmed
        && confirm.platform == platform
        && normalize_account(confirm.account_id.as_deref()) == normalize_account(account_id)
}

pub fn validate_config(config: &VideoConfig) -> Result<(), String> {
    if !(1..=240).contains(&config.max_minutes) {
        return Err("maxMinutes 需要在 1 到 240 分钟之间。".to_string());
    }
    if !(15..=600).contains(&config.page_interval_seconds) {
        return Err("pageIntervalSeconds 需要在 15 到 600 秒之间。".to_string());
    }
    if !(1..=5).contains(&config.sample_interval_seconds) {
        return Err("sampleIntervalSeconds 需要在 1 到 5 秒之间。".to_string());
    }
    if !(20..=500).contains(&config.max_items) {
        return Err("maxItems 需要在 20 到 500 之间。".to_string());
    }
    if !(1..=5).contains(&config.daily_deliveries) {
        return Err("dailyDeliveries 需要在 1 到 5 次之间。".to_string());
    }
    if config.auto_like_daily_limit > 10 {
        return Err("autoLikeDailyLimit 需要在 0 到 10 之间。".to_string());
    }
    if config.auto_favorite_daily_limit > 5 {
        return Err("autoFavoriteDailyLimit 需要在 0 到 5 之间。".to_string());
    }
    Ok(())
}

/// 合并 patch 后整体校验；越界直接报错，不返回截断值。
pub fn apply_patch(base: &VideoConfig, patch: &VideoConfigPatch) -> Result<VideoConfig, String> {
    let mut next = base.clone();
    if let Some(value) = patch.provider {
        next.provider = value;
    }
    if let Some(value) = patch.max_minutes {
        next.max_minutes = value;
    }
    if let Some(value) = patch.page_interval_seconds.or(patch.interval_seconds) {
        next.page_interval_seconds = value;
    }
    if let Some(value) = patch.sample_interval_seconds {
        next.sample_interval_seconds = value;
    }
    if let Some(value) = patch.max_items {
        next.max_items = value;
    }
    if let Some(value) = patch.daily_deliveries {
        next.daily_deliveries = value;
    }
    if let Some(value) = patch.channel_priority {
        next.channel_priority = value;
    }
    if let Some(value) = patch.model_summary {
        next.model_summary = value;
    }
    if let Some(value) = patch.auto_comment {
        next.auto_comment = value;
    }
    if let Some(value) = patch.comment_dry_run {
        next.comment_dry_run = value;
    }
    if let Some(value) = patch.comment_confirm {
        next.comment_confirm = value;
    }
    if let Some(value) = patch.auto_like {
        next.auto_like = value;
    }
    if let Some(value) = patch.auto_favorite {
        next.auto_favorite = value;
    }
    if let Some(value) = patch.auto_like_daily_limit {
        next.auto_like_daily_limit = value;
    }
    if let Some(value) = patch.auto_favorite_daily_limit {
        next.auto_favorite_daily_limit = value;
    }
    if let Some(value) = patch.keep_profile_on_clear {
        next.keep_profile_on_clear = value;
    }
    validate_config(&next)?;
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_valid() {
        assert!(validate_config(&VideoConfig::default()).is_ok());
    }

    #[test]
    fn legacy_modes_cannot_disable_login_on_load_or_patch() {
        for provider in ["bilibili", "douyin", "xiaohongshu"] {
            for mode in ["guest", "temp", "anonymous", "required"] {
                let legacy = serde_json::json!({
                    "provider": provider, "loginMode": mode, "accountMode": mode,
                    "requireLogin": false, "maxMinutes": 42
                });
                let loaded: VideoConfig = serde_json::from_value(legacy.clone()).unwrap();
                let patch: VideoConfigPatch = serde_json::from_value(legacy).unwrap();
                for config in [loaded, apply_patch(&VideoConfig::default(), &patch).unwrap()] {
                    assert_eq!(config.provider.as_str(), provider);
                    assert_eq!(config.max_minutes, 42);
                    assert_eq!(serde_json::to_value(config).unwrap()["loginMode"], "required");
                }
            }
        }
    }

    #[test]
    fn rejects_out_of_range_without_truncating() {
        let mut config = VideoConfig::default();
        config.sample_interval_seconds = 6;
        assert!(validate_config(&config).is_err());

        let mut config = VideoConfig::default();
        config.max_items = 501;
        assert!(validate_config(&config).is_err());

        let mut config = VideoConfig::default();
        config.daily_deliveries = 6;
        assert!(validate_config(&config).is_err());

        let mut config = VideoConfig::default();
        config.auto_favorite_daily_limit = 6;
        assert!(validate_config(&config).is_err());
    }

    #[test]
    fn legacy_interval_field_maps_to_page_interval() {
        let patch: VideoConfigPatch =
            serde_json::from_str(r#"{"intervalSeconds": 90}"#).expect("patch");
        let next = apply_patch(&VideoConfig::default(), &patch).expect("valid");
        assert_eq!(next.page_interval_seconds, 90);
    }

    #[test]
    fn auto_comment_requires_explicit_patch() {
        assert!(!VideoConfig::default().auto_comment);
        assert!(VideoConfig::default().comment_dry_run);
        assert!(!VideoConfig::default().comment_confirm);
        let patch: VideoConfigPatch =
            serde_json::from_str(r#"{"autoComment": true, "commentConfirm": true}"#).expect("patch");
        let next = apply_patch(&VideoConfig::default(), &patch).expect("valid");
        assert!(next.auto_comment);
        assert!(next.comment_confirm);
    }

    #[test]
    fn doubao_comment_model_carries_model_and_effort() {
        let patch: VideoConfigPatch = serde_json::from_str(
            r#"{"commentModel":{"backend":"doubao","doubaoModel":"GLM 5.4","doubaoEffort":"max"}}"#,
        )
        .expect("patch");
        let model = patch.comment_model.expect("comment model");
        assert_eq!(model.backend, "doubao");
        assert_eq!(model.doubao_model, "GLM 5.4");
        assert_eq!(model.doubao_effort, "max");
    }

    #[test]
    fn boundaries_are_inclusive() {
        let mut config = VideoConfig::default();
        config.max_minutes = 1;
        config.page_interval_seconds = 15;
        config.max_items = 20;
        assert!(validate_config(&config).is_ok());

        config.max_minutes = 240;
        config.page_interval_seconds = 600;
        config.max_items = 500;
        assert!(validate_config(&config).is_ok());
    }
}
