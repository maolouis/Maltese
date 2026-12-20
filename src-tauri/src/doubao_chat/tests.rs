//! `doubao_chat` 的私有逻辑单测，独立文件避免继续占用主文件行数预算。

use super::recovery::*;
use super::*;

#[test]
fn initialize_params_do_not_declare_auth_capability() {
    let params = initialize_params();
    let caps = params["clientCapabilities"].as_object().expect("capabilities");
    assert!(caps.contains_key("terminal"));
    assert!(
        !caps.contains_key("auth"),
        "doubao 2.38.4 rejects session/new with --permission-mode default when client declares auth capability"
    );
}

#[test]
fn persona_matches_each_pet_character() {
    assert!(persona("xiaobai").contains("小白"));
    assert!(persona("xiaojimao").contains("小鸡毛"));
    assert!(persona("duo").contains("小白："));
    assert!(persona("duo").contains("小鸡毛："));
    assert!(persona("unknown").contains("小白"));
}

#[test]
fn assistant_persona_is_used_when_dog_persona_is_off() {
    assert_eq!(
        persona("assistant"),
        crate::chat_persona::ASSISTANT_PERSONA
    );
    assert!(!persona("assistant").contains("马尔济斯"));
    assert!(!persona("assistant").contains("小鸡毛"));
}

#[test]
fn missing_session_error_is_detected_for_retry() {
    // 事件解析已经搬到 doubao_stream.rs；这里只验证「换新会话重试」的判定。
    assert!(looks_like_missing_session(
        "豆包 CLI 出错：数据不存在（错误码 712017001）"
    ));
    assert!(looks_like_missing_session("会话不存在"));
    assert!(!looks_like_missing_session("豆包 CLI 不接受这次的参数"));
}

#[test]
fn maps_not_logged_in_to_actionable_chinese_hint() {
    let message = map_error_message("未登录，请先执行 doubao login", "", Some(1));
    assert!(message.contains("doubao login"));
    assert!(message.starts_with("豆包 CLI 还没登录"));
}

#[test]
fn maps_invalid_arguments_and_keeps_original_text() {
    let message = map_error_message("--model 参数非法：不支持此模型。", "", Some(2));
    assert!(message.contains("不接受这次的参数"));
    assert!(message.contains("不支持此模型"));
}

#[test]
fn cli_detail_skips_runtime_logs() {
    let stderr = "[cli-chat] {\"level\":\"info\"}\n真正的错误：磁盘满了\n";
    assert_eq!(cli_detail(stderr).as_deref(), Some("真正的错误：磁盘满了"));
    assert_eq!(cli_detail("[cli-chat] {\"level\":\"info\"}\n"), None);
}

#[test]
fn load_session_falls_back_on_32602_working_directory_mismatch() {
    // 2.38.4 实测文案：会话属于别的工作目录 → -32602；必须自愈回退 session/new。
    let mismatch = AcpErrorInfo {
        code: -32602,
        raw: "Invalid params: The requested session belongs to a different working directory"
            .into(),
        message: "豆包 CLI 不接受这次的参数：Invalid params: The requested session belongs to a different working directory".into(),
        kind: crate::doubao_acp::AcpErrorKind::InvalidArguments,
    };
    assert!(load_session_recoverable(&mismatch.message, Some(&mismatch)));
    // 会话已不存在：沿用旧兜底（-32002 Resource not found）。
    let missing = AcpErrorInfo {
        code: -32002,
        raw: "Resource not found".into(),
        message: "豆包 CLI ACP 协议错误（-32002）：Resource not found".into(),
        kind: crate::doubao_acp::AcpErrorKind::NotFound,
    };
    assert!(load_session_recoverable(&missing.message, Some(&missing)));
}

#[test]
fn load_session_does_not_swallow_permission_mode_32602() {
    // 权限模式的 -32602 必须继续走 mode_unavailable 的单次重启分支，不能被自愈吞掉。
    let mode = AcpErrorInfo {
        code: -32602,
        raw: "所选权限模式不可用".into(),
        message: "豆包 CLI 不接受这次的参数：所选权限模式不可用".into(),
        kind: crate::doubao_acp::AcpErrorKind::InvalidArguments,
    };
    assert!(crate::doubao_acp::mode_unavailable(&mode));
    assert!(!load_session_recoverable(&mode.message, Some(&mode)));
}

#[test]
fn load_session_recoverable_requires_load_stage_error_info() {
    // 没有结构化错误（例如传输层失败）时不擅自当成失效会话。
    assert!(!load_session_recoverable("豆包 CLI 超过 20 秒没有完成打开豆包会话", None));
    // 不是 -32602 的参数错误也不自愈。
    let other = AcpErrorInfo {
        code: -32603,
        raw: "internal error".into(),
        message: "豆包 CLI 不接受这次的参数：internal error".into(),
        kind: crate::doubao_acp::AcpErrorKind::Protocol,
    };
    assert!(!load_session_recoverable(&other.message, Some(&other)));
}

#[test]
fn strip_verbatim_prefix_restores_plain_windows_paths() {
    assert_eq!(
        strip_verbatim_prefix(PathBuf::from(r"\\?\E:\Maltese2\data\doubao-chat")),
        PathBuf::from(r"E:\Maltese2\data\doubao-chat")
    );
    assert_eq!(
        strip_verbatim_prefix(PathBuf::from(r"\\?\UNC\srv\share\doubao-chat")),
        PathBuf::from(r"\\srv\share\doubao-chat")
    );
    // 已经是普通路径时原样返回。
    assert_eq!(
        strip_verbatim_prefix(PathBuf::from(r"E:\Maltese2\data\doubao-chat")),
        PathBuf::from(r"E:\Maltese2\data\doubao-chat")
    );
}

#[test]
fn normalize_workspace_path_keeps_real_dir_and_drops_verbatim_prefix() {
    let root = std::env::temp_dir().join(format!(
        "maltese-ws-norm-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    std::fs::create_dir_all(&root).expect("create temp ws");
    let normalized = normalize_workspace_path(&root);
    assert!(normalized.is_absolute());
    assert!(!normalized.to_string_lossy().starts_with(r"\\?\"));
    // 规范化后仍指向同一个目录。
    assert_eq!(
        std::fs::canonicalize(&normalized).expect("canonical"),
        std::fs::canonicalize(&root).expect("canonical")
    );
    let _ = std::fs::remove_dir_all(&root);
    // 目录不存在时回退原路径，不 panic、不阻断聊天。
    let missing = PathBuf::from(r"E:\definitely-not-here\doubao-chat");
    assert_eq!(normalize_workspace_path(&missing), missing);
}

#[test]
fn stale_session_reset_notice_is_user_visible_and_non_blocking() {
    assert!(!STALE_SESSION_RESET_NOTICE.trim().is_empty());
    assert!(STALE_SESSION_RESET_NOTICE.contains("自动新建会话"));
}


#[test]
fn video_comment_forces_strict_even_when_doubao_is_read_write() {
    let policy = crate::agent_permission::ResolvedPolicy {
        cli_id: "doubao".to_string(),
        tier: AgentTier::ReadWrite,
        supported_tiers: vec![AgentTier::Strict, AgentTier::ReadOnly, AgentTier::ReadWrite],
        workspace: std::path::PathBuf::from(r"C:\Users\a\doubao-chat"),
        read_roots: Vec::new(),
        reason: None,
        updated_at: None,
    };
    assert_eq!(crate::agent_permission::effective_chat_tier(&policy, false).unwrap(), AgentTier::ReadWrite);
    assert_eq!(crate::agent_permission::effective_chat_tier(&policy, true).unwrap(), AgentTier::Strict);
}

#[test]
fn background_and_unknown_sources_cannot_gain_interactive_privileges() {
    use crate::agent_permission::{decide_tool, effective_chat_tier, AgentTier, PolicyContext};
    use crate::agent_tools::ToolKind;
    let mut policy = crate::agent_permission::policy_for_chat("doubao");
    policy.tier = AgentTier::All;
    let previous_confirmation = crate::agent_permission::all_confirmed_this_run();
    crate::agent_permission::set_all_confirmation_for_test(true);
    assert_eq!(crate::agent_permission::runtime_tier(&policy).unwrap(), AgentTier::All);
    for source in [Some("proactive"), Some("retry"), Some("skill"), Some("other"), None] {
        let strict = !interactive_source(source, "main", Some("request"));
        let tier = effective_chat_tier(&policy, strict).unwrap();
        assert_eq!(tier, AgentTier::Strict);
        let ctx = PolicyContext { tier, workspace: &policy.workspace, read_roots: &policy.read_roots, data_root: &policy.workspace };
        assert!(!decide_tool(&ctx, ToolKind::Execute, &[]).allowed);
    }
    assert!(interactive_source(Some("chat"), "main", Some("request")));
    assert!(!interactive_source(Some("chat"), "settings", Some("request")));
    assert!(!interactive_source(Some("chat"), "main", None));
    crate::agent_permission::set_all_confirmation_for_test(previous_confirmation);
}
