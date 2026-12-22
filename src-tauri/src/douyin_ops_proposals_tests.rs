// T-61 提案状态机单测：纯内存，不启动 CLI、不联网。

use super::*;
use std::sync::Arc;

const NOW: i64 = 1_800_000_000;

fn draft(text: &str) -> ProposalDraft {
    ProposalDraft {
        account_open_id: "open-user-1".to_string(),
        account_nickname: "测试账号".to_string(),
        video_id: "video-1".to_string(),
        video_title: "作品标题".to_string(),
        video_share_url: Some("https://example.com/video-1".to_string()),
        comment_id: "comment-1".to_string(),
        comment_author: "观众A".to_string(),
        comment_text: "拍得真好".to_string(),
        reply_text: text.to_string(),
        source_channel: "pet-chat".to_string(),
        source_window: "main".to_string(),
        source_request_id: "req-1".to_string(),
    }
}

fn proposed(store: &ProposalStore) -> ProposalView {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT_ID: AtomicUsize = AtomicUsize::new(0);
    let id = format!("dyp_test_{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
    store
        .propose_with_id(draft("谢谢喜欢"), NOW, id)
        .expect("propose")
}

fn confirmed(store: &ProposalStore) -> ProposalView {
    let view = proposed(store);
    store
        .confirm(&view.id, &view.snapshot_digest, "main", NOW + 1)
        .expect("confirm")
}

#[test]
fn propose_builds_snapshot_without_exposing_open_id() {
    let store = ProposalStore::new();
    let view = proposed(&store);
    assert_eq!(view.state, ProposalState::Proposed);
    assert_eq!(view.expires_at, NOW + PROPOSAL_TTL_SECONDS);
    assert_eq!(view.reply_text, "谢谢喜欢");
    assert_eq!(view.account_nickname, "测试账号");
    assert_eq!(view.operation, "reply_comment");
    assert_eq!(view.reply_digest, text_digest("谢谢喜欢"));
    assert_eq!(view.comment_digest, text_digest("拍得真好"));
    assert_eq!(view.snapshot_digest.len(), 64);
    let serialized = serde_json::to_string(&view).expect("json");
    assert!(!serialized.contains("open-user-1"), "视图不得暴露 open_id");
    assert!(!serialized.contains("accountOpenId"));
    assert!(!serialized.contains("account_open_id"));
}

#[test]
fn propose_trims_text_and_rejects_invalid_input() {
    let store = ProposalStore::new();
    let view = store
        .propose_with_id(draft("  谢谢喜欢 \n"), NOW, "dyp_trim".to_string())
        .expect("propose");
    assert_eq!(view.reply_text, "谢谢喜欢");

    let empty = store
        .propose_with_id(draft("   "), NOW, "dyp_e".to_string())
        .expect_err("empty");
    assert_eq!(empty.code, "INVALID_ARGUMENT");
    let long = store
        .propose_with_id(draft(&"长".repeat(501)), NOW, "dyp_l".to_string())
        .expect_err("long");
    assert_eq!(long.code, "INVALID_ARGUMENT");
    let mut missing_video = draft("好");
    missing_video.video_id = " ".to_string();
    assert_eq!(
        store
            .propose_with_id(missing_video, NOW, "dyp_v".to_string())
            .expect_err("video")
            .code,
        "INVALID_ARGUMENT"
    );
    let mut missing_account = draft("好");
    missing_account.account_open_id = String::new();
    assert_eq!(
        store
            .propose_with_id(missing_account, NOW, "dyp_a".to_string())
            .expect_err("account")
            .code,
        "NOT_LOGGED_IN"
    );
}

#[test]
fn snapshot_digest_binds_text_target_and_expiry() {
    let store = ProposalStore::new();
    let first = proposed(&store);
    // 旧 proposed 被取消，新提案生成；过期时间不同 → 摘要必须不同。
    store
        .propose_with_id(draft("谢谢喜欢"), NOW + 1, "dyp_second".to_string())
        .expect("replace proposed");
    let replaced = store.get(&first.id, NOW + 1).expect("old");
    assert_eq!(replaced.state, ProposalState::Cancelled);
    assert_eq!(replaced.error_code.as_deref(), Some("SUPERSEDED"));
    let list = store.list(NOW + 1);
    let fresh = list
        .iter()
        .find(|item| item.id != first.id)
        .expect("new proposal");
    assert_eq!(fresh.expires_at, NOW + 1 + PROPOSAL_TTL_SECONDS);
    assert_ne!(fresh.snapshot_digest, first.snapshot_digest);
}

#[test]
fn propose_replaces_only_proposed_and_blocks_when_confirmed_or_submitting() {
    let store = ProposalStore::new();
    let first = proposed(&store);
    let second = store
        .propose_with_id(draft("第二条"), NOW + 2, "dyp_two".to_string())
        .expect("replace proposed");
    assert_eq!(second.state, ProposalState::Proposed);
    assert_eq!(
        store.get(&first.id, NOW + 2).expect("old").state,
        ProposalState::Cancelled
    );

    let confirmed_view = store
        .confirm(&second.id, &second.snapshot_digest, "main", NOW + 3)
        .expect("confirm");
    assert_eq!(confirmed_view.state, ProposalState::Confirmed);
    let blocked = store
        .propose_with_id(draft("第三条"), NOW + 4, "dyp_three".to_string())
        .expect_err("active confirmed");
    assert_eq!(blocked.code, "ACTIVE_PROPOSAL_EXISTS");

    store
        .consume_for_submit(&second.id, NOW + 4)
        .expect("consume");
    let blocked_submitting = store
        .propose_with_id(draft("第四条"), NOW + 5, "dyp_four".to_string())
        .expect_err("submitting");
    assert_eq!(blocked_submitting.code, "ACTIVE_PROPOSAL_EXISTS");
}

#[test]
fn different_targets_do_not_conflict() {
    let store = ProposalStore::new();
    let first = proposed(&store);
    let mut other = draft("另一条评论的回复");
    other.comment_id = "comment-2".to_string();
    let second = store
        .propose_with_id(other, NOW + 1, "dyp_other".to_string())
        .expect("other target");
    assert_eq!(store.get(&first.id, NOW + 1).expect("first").state, ProposalState::Proposed);
    assert_eq!(second.state, ProposalState::Proposed);
}

#[test]
fn confirm_requires_exact_snapshot_digest() {
    let store = ProposalStore::new();
    let view = proposed(&store);
    let error = store
        .confirm(&view.id, "deadbeef", "main", NOW + 1)
        .expect_err("mismatch");
    assert_eq!(error.code, "CONFIRMATION_MISMATCH");
    assert_eq!(store.get(&view.id, NOW + 1).expect("view").state, ProposalState::Proposed);

    let confirmed = store
        .confirm(&view.id, &view.snapshot_digest, "main", NOW + 2)
        .expect("confirm");
    assert_eq!(confirmed.state, ProposalState::Confirmed);
    assert_eq!(confirmed.confirmed_at, Some(NOW + 2));
    assert_eq!(confirmed.confirmed_by_window.as_deref(), Some("main"));
    assert_eq!(confirmed.confirm_expires_at, Some(NOW + 2 + CONFIRM_WINDOW_SECONDS));
}

#[test]
fn confirm_is_idempotent_but_does_not_extend_window() {
    let store = ProposalStore::new();
    let view = proposed(&store);
    let first = store
        .confirm(&view.id, &view.snapshot_digest, "main", NOW + 10)
        .expect("confirm");
    let second = store
        .confirm(&view.id, &view.snapshot_digest, "main", NOW + 50)
        .expect("repeat confirm");
    assert_eq!(second.confirmed_at, first.confirmed_at);
    assert_eq!(second.state, ProposalState::Confirmed);
}

#[test]
fn proposal_expires_after_ttl() {
    let store = ProposalStore::new();
    let view = proposed(&store);
    let error = store
        .confirm(&view.id, &view.snapshot_digest, "main", NOW + PROPOSAL_TTL_SECONDS)
        .expect_err("expired");
    assert_eq!(error.code, "PROPOSAL_EXPIRED");
    let stored = store.get(&view.id, NOW + PROPOSAL_TTL_SECONDS).expect("view");
    assert_eq!(stored.state, ProposalState::Expired);
    assert_eq!(stored.error_code.as_deref(), Some("PROPOSAL_EXPIRED"));
}

#[test]
fn confirmed_proposal_expires_after_confirm_window() {
    let store = ProposalStore::new();
    let view = confirmed(&store);
    let error = store
        .validate_for_submit(&view.id, NOW + 1 + CONFIRM_WINDOW_SECONDS)
        .expect_err("confirm window expired");
    assert_eq!(error.code, "CONFIRM_WINDOW_EXPIRED");
    let stored = store
        .get(&view.id, NOW + 1 + CONFIRM_WINDOW_SECONDS)
        .expect("view");
    assert_eq!(stored.state, ProposalState::Expired);
    assert_eq!(stored.error_code.as_deref(), Some("CONFIRM_WINDOW_EXPIRED"));
}

#[test]
fn submit_without_confirmation_is_rejected() {
    let store = ProposalStore::new();
    let view = proposed(&store);
    let error = store.validate_for_submit(&view.id, NOW + 1).expect_err("not confirmed");
    assert_eq!(error.code, "CONFIRMATION_REQUIRED");
    let error = store.consume_for_submit(&view.id, NOW + 1).expect_err("not confirmed");
    assert_eq!(error.code, "CONFIRMATION_REQUIRED");
    assert_eq!(store.get(&view.id, NOW + 1).expect("view").state, ProposalState::Proposed);
    assert_eq!(store.list(NOW + 1).len(), 1);
}

#[test]
fn consume_is_single_use_and_enters_submitting() {
    let store = ProposalStore::new();
    let view = confirmed(&store);
    let ticket = store.consume_for_submit(&view.id, NOW + 2).expect("consume");
    assert_eq!(ticket.reply_text, "谢谢喜欢");
    assert_eq!(ticket.account_open_id, "open-user-1");
    let current = store.get(&view.id, NOW + 2).expect("view");
    assert_eq!(current.state, ProposalState::Submitting);
    assert_eq!(
        current.submission.as_ref().map(|s| s.send_attempted),
        Some(false)
    );
    let second = store.consume_for_submit(&view.id, NOW + 2).expect_err("second consume");
    assert_eq!(second.code, "SUBMIT_IN_PROGRESS");
    let second_validate = store.validate_for_submit(&view.id, NOW + 2).expect_err("validate");
    assert_eq!(second_validate.code, "SUBMIT_IN_PROGRESS");
}

#[test]
fn verified_submission_is_terminal_and_cannot_resend() {
    let store = ProposalStore::new();
    let view = confirmed(&store);
    store.consume_for_submit(&view.id, NOW + 2).expect("consume");
    let finished = store
        .finish_submit(
            &view.id,
            SubmitOutcome::Verified {
                log_id: Some("log-1".to_string()),
                receipt_comment_id: Some("reply-9".to_string()),
                attempts: 1,
            },
            NOW + 3,
        )
        .expect("finish");
    assert_eq!(finished.state, ProposalState::SubmittedVerified);
    let submission = finished.submission.expect("submission");
    assert!(submission.send_attempted);
    assert_eq!(submission.log_id.as_deref(), Some("log-1"));
    assert_eq!(submission.receipt_comment_id.as_deref(), Some("reply-9"));
    assert_eq!(submission.readback_verdict.as_deref(), Some("verified"));
    let error = store.consume_for_submit(&view.id, NOW + 4).expect_err("already");
    assert_eq!(error.code, "ALREADY_SUBMITTED");
}

#[test]
fn outcome_states_use_required_messages() {
    let store = ProposalStore::new();

    let unverified = confirmed(&store);
    store.consume_for_submit(&unverified.id, NOW + 2).expect("consume");
    let finished = store
        .finish_submit(
            &unverified.id,
            SubmitOutcome::Unverified {
                log_id: None,
                reason: "没有读到新回复".to_string(),
                attempts: 3,
            },
            NOW + 10,
        )
        .expect("finish");
    assert_eq!(finished.state, ProposalState::SubmittedUnverified);
    assert!(finished
        .error_message
        .as_deref()
        .unwrap_or("")
        .contains("切勿重复发送"));
    assert_eq!(finished.submission.expect("sub").readback_attempts, 3);

    let mut draft_unknown = draft("未知结果");
    draft_unknown.comment_id = "comment-unknown".to_string();
    let unknown = store
        .propose_with_id(draft_unknown, NOW, "dyp_unknown".to_string())
        .expect("propose");
    store.confirm(&unknown.id, &unknown.snapshot_digest, "main", NOW + 1).expect("confirm");
    store.consume_for_submit(&unknown.id, NOW + 2).expect("consume");
    let finished = store
        .finish_submit(
            &unknown.id,
            SubmitOutcome::Unknown {
                log_id: None,
                message: "timeout".to_string(),
            },
            NOW + 3,
        )
        .expect("finish");
    assert_eq!(finished.state, ProposalState::SubmitUnknown);
    assert!(finished
        .error_message
        .as_deref()
        .unwrap_or("")
        .contains("不要重复发送"));

    let mut draft_failed = draft("业务失败");
    draft_failed.comment_id = "comment-failed".to_string();
    let failed = store
        .propose_with_id(draft_failed, NOW, "dyp_failed".to_string())
        .expect("propose");
    store.confirm(&failed.id, &failed.snapshot_digest, "main", NOW + 1).expect("confirm");
    store.consume_for_submit(&failed.id, NOW + 2).expect("consume");
    let finished = store
        .finish_submit(
            &failed.id,
            SubmitOutcome::Failed {
                code: "CLI_FAILED".to_string(),
                message: "频率限制".to_string(),
                log_id: None,
            },
            NOW + 3,
        )
        .expect("finish");
    assert_eq!(finished.state, ProposalState::Failed);
    assert_eq!(finished.error_message.as_deref(), Some("未发送成功：频率限制"));
}

#[test]
fn blocked_proposal_records_no_send_attempt() {
    let store = ProposalStore::new();
    let view = confirmed(&store);
    let blocked = store
        .mark_blocked(&view.id, "ACCOUNT_CHANGED", "账号已变化", NOW + 2)
        .expect("blocked");
    assert_eq!(blocked.state, ProposalState::Blocked);
    assert_eq!(blocked.error_code.as_deref(), Some("ACCOUNT_CHANGED"));
    let submission = blocked.submission.expect("submission");
    assert!(!submission.send_attempted);
    assert_eq!(submission.readback_verdict.as_deref(), Some("blocked"));
    let error = store.consume_for_submit(&view.id, NOW + 3).expect_err("blocked");
    assert_eq!(error.code, "PROPOSAL_STATE_INVALID");
}

#[test]
fn mark_blocked_does_not_clobber_submitting() {
    let store = ProposalStore::new();
    let view = confirmed(&store);
    store.consume_for_submit(&view.id, NOW + 2).expect("consume");
    let unchanged = store
        .mark_blocked(&view.id, "ACCOUNT_CHANGED", "账号已变化", NOW + 3)
        .expect("no-op");
    assert_eq!(unchanged.state, ProposalState::Submitting);
    assert_eq!(unchanged.error_code, None);
}

#[test]
fn cancel_only_from_proposed_or_confirmed() {
    let store = ProposalStore::new();
    let proposed_view = proposed(&store);
    let cancelled = store.cancel(&proposed_view.id, NOW + 1).expect("cancel");
    assert_eq!(cancelled.state, ProposalState::Cancelled);
    assert_eq!(
        store.consume_for_submit(&proposed_view.id, NOW + 2).expect_err("cancelled").code,
        "PROPOSAL_CANCELLED"
    );

    let confirmed_view = confirmed(&store);
    let cancelled = store.cancel(&confirmed_view.id, NOW + 2).expect("cancel");
    assert_eq!(cancelled.state, ProposalState::Cancelled);

    let submitting_view = confirmed(&store);
    store.consume_for_submit(&submitting_view.id, NOW + 2).expect("consume");
    let error = store.cancel(&submitting_view.id, NOW + 3).expect_err("submitting");
    assert_eq!(error.code, "SUBMIT_IN_PROGRESS");
}

#[test]
fn terminal_proposals_cannot_be_cancelled() {
    let store = ProposalStore::new();
    let view = confirmed(&store);
    store.consume_for_submit(&view.id, NOW + 2).expect("consume");
    store
        .finish_submit(
            &view.id,
            SubmitOutcome::Unknown {
                log_id: None,
                message: "timeout".to_string(),
            },
            NOW + 3,
        )
        .expect("finish");
    let error = store.cancel(&view.id, NOW + 4).expect_err("unknown terminal");
    assert_eq!(error.code, "PROPOSAL_STATE_INVALID");
    let fresh_store = ProposalStore::new();
    let fresh = proposed(&fresh_store);
    let readback_error = fresh_store
        .record_readback(
            &fresh.id,
            ReadbackVerdict::Unverified {
                reason: "x".to_string(),
            },
            NOW + 5,
        )
        .expect_err("proposed not submitted");
    assert_eq!(readback_error.code, "PROPOSAL_NOT_SUBMITTED");
}

#[test]
fn readback_upgrades_unverified_and_never_downgrades_verified() {
    let store = ProposalStore::new();
    let view = confirmed(&store);
    store.consume_for_submit(&view.id, NOW + 2).expect("consume");
    store
        .finish_submit(
            &view.id,
            SubmitOutcome::Unverified {
                log_id: None,
                reason: "暂时没有读到".to_string(),
                attempts: 1,
            },
            NOW + 3,
        )
        .expect("finish");
    let still = store
        .record_readback(
            &view.id,
            ReadbackVerdict::Unverified {
                reason: "还是没有读到".to_string(),
            },
            NOW + 5,
        )
        .expect("readback");
    assert_eq!(still.state, ProposalState::SubmittedUnverified);
    assert_eq!(still.submission.as_ref().expect("sub").readback_attempts, 2);

    let upgraded = store
        .record_readback(
            &view.id,
            ReadbackVerdict::Verified {
                receipt_comment_id: Some("reply-1".to_string()),
            },
            NOW + 6,
        )
        .expect("readback");
    assert_eq!(upgraded.state, ProposalState::SubmittedVerified);
    assert_eq!(
        upgraded.submission.as_ref().expect("sub").receipt_comment_id.as_deref(),
        Some("reply-1")
    );

    let not_downgraded = store
        .record_readback(
            &view.id,
            ReadbackVerdict::Unverified {
                reason: "列表抖动".to_string(),
            },
            NOW + 7,
        )
        .expect("readback");
    assert_eq!(not_downgraded.state, ProposalState::SubmittedVerified);
}

#[test]
fn readback_verified_upgrades_submit_unknown() {
    let store = ProposalStore::new();
    let view = confirmed(&store);
    store.consume_for_submit(&view.id, NOW + 2).expect("consume");
    store
        .finish_submit(
            &view.id,
            SubmitOutcome::Unknown {
                log_id: None,
                message: "timeout".to_string(),
            },
            NOW + 3,
        )
        .expect("finish");
    let upgraded = store
        .record_readback(
            &view.id,
            ReadbackVerdict::Verified {
                receipt_comment_id: None,
            },
            NOW + 20,
        )
        .expect("readback");
    assert_eq!(upgraded.state, ProposalState::SubmittedVerified);
}

#[test]
fn restart_fails_closed_for_old_ids() {
    let first = ProposalStore::new();
    let view = confirmed(&first);
    drop(first);
    let restarted = ProposalStore::new();
    let error = restarted.get(&view.id, NOW + 2).expect_err("restart");
    assert_eq!(error.code, "PROPOSAL_NOT_FOUND");
    assert!(restarted.list(NOW + 2).is_empty());
}

#[test]
fn concurrent_consume_allows_exactly_one_submission() {
    let store = Arc::new(ProposalStore::new());
    let view = confirmed(&store);
    let mut handles = Vec::new();
    for _ in 0..8 {
        let store = Arc::clone(&store);
        let id = view.id.clone();
        handles.push(std::thread::spawn(move || store.consume_for_submit(&id, NOW + 2)));
    }
    let mut successes = 0;
    let mut errors = Vec::new();
    for handle in handles {
        match handle.join().expect("join") {
            Ok(_) => successes += 1,
            Err(error) => errors.push(error.code),
        }
    }
    assert_eq!(successes, 1);
    assert_eq!(errors.len(), 7);
    assert!(errors.iter().all(|code| *code == "SUBMIT_IN_PROGRESS"));
}

#[test]
fn concurrent_propose_different_ids_only_one_proposed_remains() {
    let store = Arc::new(ProposalStore::new());
    let mut handles = Vec::new();
    for index in 0..6 {
        let store = Arc::clone(&store);
        handles.push(std::thread::spawn(move || {
            store.propose_with_id(draft("并发提案"), NOW, format!("dyp_{index}"))
        }));
    }
    for handle in handles {
        handle.join().expect("join").expect("propose");
    }
    let list = store.list(NOW + 1);
    let proposed_count = list
        .iter()
        .filter(|item| item.state == ProposalState::Proposed)
        .count();
    assert_eq!(proposed_count, 1);
    assert_eq!(list.len(), 6);
}

#[test]
fn normalization_collapses_whitespace_punctuation_and_case() {
    assert_eq!(normalize_match_text(" 你好，世界！ "), "你好世界");
    assert_eq!(normalize_match_text("Hello, World!"), "helloworld");
    assert_eq!(normalize_match_text("好 的 呀~"), "好的呀");
    assert_ne!(normalize_match_text("谢谢喜欢"), normalize_match_text("谢谢"));
}

#[test]
fn generated_ids_are_prefixed_and_unique() {
    let first = generate_proposal_id();
    let second = generate_proposal_id();
    assert!(first.starts_with("dyp_"));
    assert_eq!(first.len(), 36);
    assert_ne!(first, second);
}

#[test]
fn audit_account_hash_never_contains_raw_open_id() {
    let hash = hash_account_id("open-user-1");
    assert_eq!(hash.len(), 16);
    assert!(!hash.contains("open-user-1"));
    assert_eq!(hash, hash_account_id(" open-user-1 "));
}