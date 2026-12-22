// 抖音开放 CLI 只读数据面的单测。
//
// 这些用例只覆盖纯 JSON 解析和本地保护逻辑，不启动真实 CLI、不联网。

use super::*;
use crate::douyin_open_cli_process::{parse_cli_json, CliProcessOutput};
use serde_json::json;

#[test]
fn auth_status_parses_valid_login() {
    let data = json!({
        "credential_status": "valid",
        "expires_at": "2026-12-04T15:53:20.0776849+08:00",
        "logged_in": true,
        "missing_scopes": [],
        "open_id": "_000TEST",
        "token_expired": false,
        "reauthorization_required": false
    });
    let status = parse_auth_status(&data);
    assert!(status.logged_in);
    assert_eq!(status.credential_status, "valid");
    assert_eq!(status.open_id.as_deref(), Some("_000TEST"));
    assert!(!status.token_expired);
}

#[test]
fn auth_status_parses_logged_out() {
    let status = parse_auth_status(&json!({ "logged_in": false }));
    assert!(!status.logged_in);
    assert!(status.open_id.is_none());
}

#[test]
fn login_begin_parses_pending_qr() {
    let data = json!({
        "status": "pending",
        "qr_image_path": "C:/temp/qr.png",
        "retry_after_seconds": 2,
        "expires_at": "2026-12-04T16:00:00+08:00"
    });
    let begin = parse_login_begin(&data);
    assert!(begin.pending);
    assert_eq!(begin.status, "pending");
    assert_eq!(begin.qr_image_path.as_deref(), Some("C:/temp/qr.png"));
    assert_eq!(begin.retry_after_seconds, 2);
    assert!(begin.qr_data_url.is_none());
}

#[test]
fn login_begin_treats_reused_login_as_success() {
    let data = json!({
        "status": "success",
        "logged_in": true,
        "reused": true,
        "expires_at": "2026-12-04T15:53:20+08:00"
    });
    let begin = parse_login_begin(&data);
    assert!(!begin.pending);
    assert!(begin.logged_in);
    assert!(begin.reused);
}

#[test]
fn login_begin_infers_pending_from_qr_path() {
    let begin = parse_login_begin(&json!({
        "qr_image_path": "C:/temp/qr.png"
    }));
    assert!(begin.pending);
    assert_eq!(begin.status, "pending");
}

#[test]
fn qr_data_url_encodes_png() {
    let path = std::env::temp_dir().join(format!("douyin-qr-{}.png", now_seconds_for_tests()));
    fs::write(&path, [0x89u8, b'P', b'N', b'G']).expect("write");
    let data_url = qr_data_url(path.to_string_lossy().as_ref()).expect("data url");
    assert!(data_url.starts_with("data:image/png;base64,"));
    let _ = fs::remove_file(path);
}

fn now_seconds_for_tests() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

#[test]
fn profile_parses_fields() {
    let info = json!({
        "OpenUid": "_000TEST",
        "Nickname": "测试账号",
        "Signature": "签名",
        "AvatarLarger": { "url_list": ["https://example.com/a.jpg"] },
        "UniqueId": "123456",
        "ShortId": "short",
        "FollowerCount": 12,
        "FollowingCount": 3,
        "AwemeCount": 7,
        "TotalFavorited": 99
    });
    let profile = parse_profile(&info);
    assert_eq!(profile.open_id, "_000TEST");
    assert_eq!(profile.nickname, "测试账号");
    assert_eq!(
        profile.avatar_url.as_deref(),
        Some("https://example.com/a.jpg")
    );
    assert_eq!(profile.follower_count, 12);
    assert_eq!(profile.aweme_count, 7);
    assert_eq!(profile.total_favorited, 99);
}

#[test]
fn video_list_parses_item_ids_and_aweme_list() {
    let value = json!({
        "data": {
            "data": {
                "ItemIds": [7712818079331539882_u64],
                "AwemeList": [{ "AwemeId": "7712818079331539883" }],
                "HasMore": false,
                "Cursor": 123
            }
        }
    });
    let ids = collect_video_ids(&value);
    assert_eq!(ids, vec!["7712818079331539882", "7712818079331539883"]);
}

#[test]
fn video_detail_parses_stats_without_play_count() {
    let value = json!({
        "data": {
            "data": {
                "VideoInfo": {
                    "7712818079331539882": {
                        "ItemInfo": {
                            "BaseInfo": {
                                "Id": 7712818079331539882_u64,
                                "CreateTime": 1795780399,
                                "ItemTitle": "标题",
                                "Desc": "描述"
                            },
                            "VideoInfo": {
                                "Cover": { "UrlList": ["https://example.com/cover.jpg"] }
                            },
                            "StatisticsInfo": {
                                "CommentCountI64": 1,
                                "DiggCountI64": 8,
                                "ShareCountI64": 3,
                                "CollectCount": 6
                            },
                            "ShareInfo": { "Url": "https://example.com/share" }
                        }
                    }
                }
            }
        }
    });
    let video = parse_video_entry(&value, "7712818079331539882").expect("video");
    assert_eq!(video.title, "标题");
    assert_eq!(video.digg_count, 8);
    assert_eq!(video.comment_count, 1);
    assert_eq!(video.share_count, 3);
    assert_eq!(video.collect_count, 6);
    assert_eq!(video.play_count, None);
    assert_eq!(video.create_time, 1795780399);
    assert_eq!(
        video.cover_url.as_deref(),
        Some("https://example.com/cover.jpg")
    );
    assert_eq!(
        video.share_url.as_deref(),
        Some("https://example.com/share")
    );
}

#[test]
fn video_detail_title_falls_back_to_first_line() {
    let value = json!({
        "data": { "data": { "VideoInfo": {
            "123": { "ItemInfo": { "BaseInfo": { "Desc": "第一行\n第二行" } } }
        }}}
    });
    let video = parse_video_entry(&value, "123").expect("video");
    assert_eq!(video.title, "第一行");
    assert_eq!(video.id, "123");
}

#[test]
fn video_detail_missing_id_returns_none() {
    let value = json!({
        "data": { "data": { "VideoInfo": {
            "123": { "ItemInfo": { "BaseInfo": { "Desc": "第一行" } } }
        }}}
    });
    assert!(parse_video_entry(&value, "456").is_none());
}

#[test]
fn comments_parse_http_response_wrapper() {
    let value = json!({
        "data": {
            "http_responses": [{
                "body": { "data": {
                    "total": 1,
                    "has_more": 0,
                    "cursor": 5,
                    "comments": [{
                        "cid": "1001",
                        "text": "评论内容",
                        "create_time": 1795780586,
                        "digg_count": 2,
                        "reply_id": "0",
                        "reply_comment": [],
                        "user": {
                            "nickname": "用户A",
                            "avatar_thumb": { "url_list": ["https://example.com/avatar.jpg"] }
                        }
                    }]
                }}
            }]
        }
    });
    let container = comment_container(&value).expect("container");
    let page = parse_comment_page(container);
    assert_eq!(page.total, 1);
    assert!(!page.has_more);
    assert_eq!(page.cursor.as_deref(), Some("5"));
    assert_eq!(page.comments.len(), 1);
    assert_eq!(page.comments[0].cid, "1001");
    assert_eq!(page.comments[0].nickname, "用户A");
    assert_eq!(page.comments[0].reply_id, None);
    assert_eq!(
        page.comments[0].avatar_url.as_deref(),
        Some("https://example.com/avatar.jpg")
    );
}

#[test]
fn comments_parse_direct_data() {
    let value = json!({ "data": { "data": { "comments": [{ "cid": "1", "text": "x" }] } } });
    let page = parse_comment_page(comment_container(&value).expect("container"));
    assert_eq!(page.comments.len(), 1);
    assert_eq!(page.comments[0].text, "x");
}

#[test]
fn comment_business_error_is_surfaced() {
    let value = json!({
        "data": {
            "http_responses": [{
                "body": { "data": { "err_no": 28001003, "err_msg": "没有权限", "comments": [] } }
            }]
        }
    });
    let container = comment_container(&value).expect("container");
    let error = business_error_from(container).expect("error");
    assert_eq!(error.code, "CLI_FAILED");
    assert_eq!(error.message, "没有权限");
}

#[test]
fn cli_error_maps_auth_required() {
    let output = CliProcessOutput {
        stdout: r#"{"ok":false,"error":{"code":"AUTH_REQUIRED","message":"login required"}}"#
            .to_string(),
        stderr: String::new(),
        code: Some(1),
    };
    let error = parse_cli_json(&output).expect_err("error");
    assert_eq!(error.code, "NOT_LOGGED_IN");
    assert!(error.message.contains("扫码"));
}

#[test]
fn cli_error_keeps_invalid_argument_message() {
    let output = CliProcessOutput {
        stdout: r#"{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"bad id"}}"#
            .to_string(),
        stderr: String::new(),
        code: Some(1),
    };
    let error = parse_cli_json(&output).expect_err("error");
    assert_eq!(error.code, "INVALID_ARGUMENT");
    assert_eq!(error.message, "bad id");
}

#[test]
fn cli_error_maps_pending() {
    let output = CliProcessOutput {
        stdout: r#"{"ok":false,"error":{"code":"AUTH_PENDING","message":"pending"}}"#.to_string(),
        stderr: String::new(),
        code: Some(1),
    };
    let error = parse_cli_json(&output).expect_err("error");
    assert_eq!(error.code, "AUTH_PENDING");
}

#[test]
fn cli_json_tolerates_warning_prefix() {
    let output = CliProcessOutput {
        stdout: "update available\n{\"ok\":true,\"data\":{}}".to_string(),
        stderr: String::new(),
        code: Some(0),
    };
    assert!(parse_cli_json(&output).is_ok());
}

#[test]
fn cli_json_reports_unparseable_output() {
    let output = CliProcessOutput {
        stdout: String::new(),
        stderr: "network unreachable".to_string(),
        code: Some(1),
    };
    let error = parse_cli_json(&output).expect_err("error");
    assert_eq!(error.code, "CLI_FAILED");
    assert!(error.message.contains("network unreachable"));
}

#[test]
fn execute_comment_reply_rejects_empty_text_before_spawn() {
    let failure = execute_comment_reply(Path::new("douyin-open-cli.exe"), "1", "2", "   ")
        .expect_err("error");
    assert_eq!(failure.kind, CommentReplyFailureKind::Definite);
    assert_eq!(failure.error.code, "INVALID_ARGUMENT");
}

#[test]
fn execute_comment_reply_rejects_overlong_text_before_spawn() {
    let text = "长".repeat(501);
    let failure = execute_comment_reply(Path::new("douyin-open-cli.exe"), "1", "2", &text)
        .expect_err("error");
    assert_eq!(failure.kind, CommentReplyFailureKind::Definite);
    assert_eq!(failure.error.code, "INVALID_ARGUMENT");
}

#[test]
fn execute_comment_reply_rejects_missing_target_before_spawn() {
    let failure = execute_comment_reply(Path::new("douyin-open-cli.exe"), " ", "2", "回复")
        .expect_err("error");
    assert_eq!(failure.kind, CommentReplyFailureKind::Definite);
    assert_eq!(failure.error.code, "INVALID_ARGUMENT");
}

#[test]
fn comment_reply_timeout_network_and_unknown_codes_are_uncertain() {
    let cases: [(&str, Option<&str>); 6] = [
        ("REQUEST_TIMEOUT", Some("log-timeout-1")),
        ("REQUEST_CANCELED", None),
        ("NETWORK_ERROR", Some("log-net-1")),
        ("CLI_TIMEOUT", None),
        ("WRITE_OUTCOME_UNKNOWN", Some("log-unknown-1")),
        ("SOME_FUTURE_ERROR_CODE", None),
    ];
    for (raw_code, log_id) in cases {
        let mut error = json!({ "code": raw_code, "message": "network blip" });
        if let Some(id) = log_id {
            error["log_id"] = json!(id);
        }
        let value = json!({ "ok": false, "error": error });
        let failure = interpret_comment_reply_value(&value).expect_err("uncertain");
        assert_eq!(
            failure.kind,
            CommentReplyFailureKind::Uncertain,
            "{raw_code} 必须按结果未知处理"
        );
        assert_eq!(failure.error.code, "WRITE_OUTCOME_UNKNOWN", "{raw_code}");
        assert_eq!(failure.error.raw_code.as_deref(), Some(raw_code), "{raw_code}");
        assert_eq!(failure.error.log_id.as_deref(), log_id, "{raw_code}");
        assert!(
            failure.error.message.contains("不要重复发送"),
            "{raw_code} 文案不能诱导重试：{}",
            failure.error.message
        );
        assert!(
            !failure.error.message.contains("请稍后重试"),
            "{raw_code} 文案不能写请稍后重试"
        );
    }
}

#[test]
fn comment_reply_explicit_business_errors_are_definite_with_raw_code_and_log_id() {
    let auth = json!({
        "ok": false,
        "error": { "code": "AUTH_REQUIRED", "message": "login required", "log_id": "log-auth-9" }
    });
    let failure = interpret_comment_reply_value(&auth).expect_err("auth definite");
    assert_eq!(failure.kind, CommentReplyFailureKind::Definite);
    assert_eq!(failure.error.code, "NOT_LOGGED_IN");
    assert_eq!(failure.error.raw_code.as_deref(), Some("AUTH_REQUIRED"));
    assert_eq!(failure.error.log_id.as_deref(), Some("log-auth-9"));

    for raw_code in [
        "AUTH_PENDING",
        "AUTH_REFRESH_FAILED",
        "INVALID_ARGUMENT",
        "PERMISSION_DENIED",
        "RATE_LIMITED",
        "RISK_CONTROL",
    ] {
        let value = json!({
            "ok": false,
            "error": { "code": raw_code, "message": "explicit rejection" }
        });
        let failure = interpret_comment_reply_value(&value).expect_err("definite");
        assert_eq!(failure.kind, CommentReplyFailureKind::Definite, "{raw_code}");
        assert_eq!(failure.error.raw_code.as_deref(), Some(raw_code), "{raw_code}");
    }
}

#[test]
fn comment_reply_business_err_no_is_definite_and_success_extracts_receipt() {
    let err_no = json!({
        "ok": true,
        "data": { "err_no": 28001003, "err_msg": "没有权限", "log_id": "log-err-2" }
    });
    let failure = interpret_comment_reply_value(&err_no).expect_err("business err");
    assert_eq!(failure.kind, CommentReplyFailureKind::Definite);
    assert_eq!(failure.error.code, "CLI_FAILED");
    assert_eq!(failure.error.raw_code.as_deref(), Some("ERR_NO_28001003"));
    assert_eq!(failure.error.log_id.as_deref(), Some("log-err-2"));

    let ok = json!({
        "ok": true,
        "data": { "log_id": "log-ok-1", "reply_comment_id": "r-1" }
    });
    let result = interpret_comment_reply_value(&ok).expect("ok");
    assert!(result.submitted);
    assert_eq!(result.log_id.as_deref(), Some("log-ok-1"));
    assert_eq!(result.receipt_comment_id.as_deref(), Some("r-1"));
}

#[test]
fn write_error_classification_matches_research_allowlist() {
    for code in [
        "REQUEST_TIMEOUT",
        "REQUEST_CANCELED",
        "NETWORK_ERROR",
        "CLI_TIMEOUT",
        "WRITE_OUTCOME_UNKNOWN",
        "SOMETHING_NEW",
    ] {
        assert!(is_uncertain_write_error_code(code), "{code}");
    }
    for code in [
        "AUTH_REQUIRED",
        "INVALID_ARGUMENT",
        "RATE_LIMITED",
        "RISK_CONTROL",
        "PERMISSION_DENIED",
    ] {
        assert!(!is_uncertain_write_error_code(code), "{code}");
    }
}

#[test]
fn parse_comment_page_keeps_reply_comment_details() {
    let container = json!({
        "comments": [{
            "cid": "1001",
            "text": "主评论",
            "reply_count": 9,
            "reply_comment": [
                { "cid": "2001", "text": "作者回复", "create_time": 123, "user": { "nickname": "作者", "uid": "u1" } },
                { "cid": "2002", "text": "路人回复", "create_time": 124, "user": { "nickname": "路人" } }
            ],
            "user": { "nickname": "观众" }
        }]
    });
    let page = parse_comment_page(&container);
    let comment = &page.comments[0];
    assert_eq!(comment.reply_comments.len(), 2);
    assert_eq!(comment.reply_count, 2);
    assert_eq!(comment.reply_comments[0].cid, "2001");
    assert_eq!(comment.reply_comments[0].nickname, "作者");
    assert_eq!(comment.reply_comments[0].user_id.as_deref(), Some("u1"));
    assert_eq!(comment.reply_comments[1].text, "路人回复");
}

#[test]
fn parse_comment_page_falls_back_to_numeric_reply_count() {
    let container = json!({
        "comments": [{ "cid": "1001", "text": "主评论", "reply_count": 4 }]
    });
    let page = parse_comment_page(&container);
    assert_eq!(page.comments[0].reply_count, 4);
    assert!(page.comments[0].reply_comments.is_empty());
}

#[test]
fn receipt_comment_id_reads_explicit_reply_fields_only() {
    assert_eq!(
        extract_receipt_comment_id(&json!({ "ok": true, "data": { "reply_comment_id": "9001" } })),
        Some("9001".to_string())
    );
    assert_eq!(
        extract_receipt_comment_id(&json!({
            "ok": true,
            "data": { "data": { "reply_comment": { "cid": "9002" } } }
        })),
        Some("9002".to_string())
    );
    assert_eq!(
        extract_receipt_comment_id(&json!({ "ok": true, "data": { "reply_id": "0", "log_id": "log-1" } })),
        None
    );
    assert_eq!(
        extract_receipt_comment_id(&json!({ "ok": true, "data": { "comment_id": "0" } })),
        None
    );
}

#[test]
fn help_probe_detects_legacy_unknown_comment_command() {
    let legacy = r#"{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"unknown command \"comment\""}}"#;
    assert!(!help_probe_supported(legacy, "", Some(1)));
    assert!(!help_probe_supported(
        r#"{"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"unknown command"}}"#,
        "",
        Some(0)
    ));
}

#[test]
fn help_probe_accepts_usage_text_and_structured_success() {
    assert!(help_probe_supported(
        "Usage: douyin-open-cli comment list --video-id <ID> [--page-size N]",
        "",
        Some(0)
    ));
    assert!(help_probe_supported(
        r#"{"ok":true,"data":{"usage":"comment reply --video-id <ID> --comment-id <ID> --text <TEXT>"}}"#,
        "",
        Some(0)
    ));
    assert!(help_probe_supported(
        r#"{"ok":true,"data":{"commands":["comment list","comment reply"]}}"#,
        "",
        None
    ));
    assert!(!help_probe_supported("", "unexpected error", Some(2)));
}

#[test]
fn version_output_takes_last_numeric_token() {
    assert_eq!(
        parse_version_output("douyin-open-cli version 0.0.39"),
        Some("0.0.39".to_string())
    );
    assert_eq!(
        parse_version_output("douyin-open-cli version unknown"),
        None
    );
}
