//! `doubao_chat` 的私有逻辑单测，独立文件避免继续占用主文件行数预算。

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
