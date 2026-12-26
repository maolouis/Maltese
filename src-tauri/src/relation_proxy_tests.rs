use super::*;
use std::path::PathBuf;

const ID: &str = "11111111-1111-4111-8111-111111111111";

fn temp_config(label: &str) -> PathBuf {
    let suffix = hex_encode(&entropy_bytes(label, 6));
    std::env::temp_dir()
        .join("maltese-t31-proxy-tests")
        .join(format!("{}-{suffix}", std::process::id()))
        .join(CONFIG_FILE_NAME)
}

fn assert_code(result: Result<ValidatedRoute, RelationProxyError>, expected: &str) {
    match result {
        Ok(route) => panic!("expected {expected}, got {}", route.label),
        Err(error) => assert_eq!(error.code, expected),
    }
}

#[test]
fn t56_whitelisted_routes_are_allowed() {
    let routes: Vec<(&str, String)> = vec![
        ("GET", "/health".to_string()),
        ("POST", "/v2/auth/register".to_string()),
        ("POST", "/v2/auth/login".to_string()),
        ("POST", "/v2/auth/recover".to_string()),
        ("POST", "/v2/auth/attach".to_string()),
        ("POST", "/v1/auth/refresh".to_string()),
        ("POST", "/v1/pairing/code".to_string()),
        ("DELETE", "/v1/pairing/code".to_string()),
        ("POST", "/v1/pairing/claims".to_string()),
        ("GET", "/v1/pairing/candidates".to_string()),
        ("POST", format!("/v1/pairing/candidates/{ID}/confirm")),
        ("POST", format!("/v1/pairing/candidates/{ID}/cancel")),
        ("POST", format!("/v1/pairing/candidates/{ID}/reject")),
        ("GET", "/v1/relations".to_string()),
        ("DELETE", format!("/v1/relations/{ID}")),
        ("POST", format!("/v1/blocks/{ID}")),
        ("POST", "/v1/reports".to_string()),
        ("DELETE", format!("/v1/devices/{ID}")),
        ("PUT", "/v1/presence".to_string()),
        ("GET", format!("/v1/presence/{ID}?since_seq=0")),
        ("POST", "/v1/rtc/sessions".to_string()),
        ("POST", format!("/v1/rtc/sessions/{ID}/signals")),
        ("GET", format!("/v1/rtc/sessions/{ID}/signals?since_seq=7")),
        ("POST", format!("/v1/rtc/sessions/{ID}/close")),
        ("GET", "/v1/reminders".to_string()),
        ("PUT", "/v1/reminders".to_string()),
        ("DELETE", format!("/v1/reminders/{ID}")),
    ];
    assert_eq!(routes.len(), 27);
    for (method, path) in routes {
        let route = validate_route(method, &path, None, "test-rid")
            .unwrap_or_else(|error| panic!("{method} {path} rejected: {}", error.code));
        assert_eq!(route.method.as_str(), method);
        assert!(route.path.starts_with('/'));
        assert!(route.label.starts_with(method));
    }
}

#[test]
fn legacy_single_sided_and_admin_routes_are_not_proxied() {
    for (method, path) in [
        ("POST", "/v1/relations/invite"),
        ("POST", "/v1/relations/accept"),
        ("GET", "/v1/admin/reports"),
        ("POST", "/v1/admin/reports/11111111-1111-4111-8111-111111111111"),
        ("POST", "/v1/auth/register"),
    ] {
        assert_code(validate_route(method, path, None, "rid"), "BAD-REQ");
    }
}

#[test]
fn ssrf_and_non_whitelisted_paths_are_rejected() {
    let bad = [
        ("GET", "http://119.91.31.134:8787/v1/relations"),
        ("GET", "https://evil.example/v1/relations"),
        ("GET", "//evil.example/v1/relations"),
        ("GET", "/v1//relations"),
        ("GET", "/v1/../v1/relations"),
        ("GET", "/v1/relations/../../etc/passwd"),
        ("GET", "/v1/relations/%2e%2e/x"),
        ("GET", "/v1/relations%2f..%2fx"),
        ("GET", "/v1/relations?x=http://evil"),
        ("GET", "/v1/relations@evil.example"),
        ("GET", "/v1/admin"),
        ("GET", "/v1/relations/not-a-uuid"),
        ("GET", "/v1/relations/11111111-1111-4111-8111-11111111111"),
        ("GET", "/v1/relations\r\nHost: evil"),
        ("GET", "/v1/relations\\..\\x"),
        ("GET", " /v1/relations"),
        ("GET", "/v1/relations/"),
        ("GET", "/v1/relations?since_seq=1&x=2"),
        ("GET", "/v1/relations?since_seq=abc"),
        ("GET", "/v1/relations?since_seq="),
        ("GET", "/v1/relations?since_seq=999999999999"),
        ("GET", "/health?probe=1"),
        ("GET", "/v1/relations/11111111-1111-4111-8111-111111111111?since_seq=1"),
        ("POST", "/v1/pairing/candidates/not-a-uuid/confirm"),
        ("POST", "/v1/pairing/candidates/11111111-1111-4111-8111-111111111111/approve"),
        ("POST", "/v1/pairing/candidates/11111111-1111-4111-8111-111111111111/confirm/extra"),
        ("GET", "/v1/pairing/claims"),
        ("POST", "/v1/pairing/code/../claims"),
        ("POST", "/v1/blocks/not-a-uuid"),
        ("DELETE", "/v1/devices/not-a-uuid"),
        ("GET", "/v2/auth/register"),
    ];
    for (method, path) in bad {
        assert_code(validate_route(method, path, None, "test-rid"), "BAD-REQ");
    }
}

#[test]
fn methods_bodies_and_size_limits_are_enforced() {
    assert_code(validate_route("POST", "/v1/relations", None, "rid"), "BAD-REQ");
    assert_code(validate_route("get", "/v1/relations", None, "rid"), "BAD-REQ");
    assert_code(validate_route("HEAD", "/health", None, "rid"), "BAD-REQ");
    assert_code(validate_route("GET", "/v1/relations", Some("{}"), "rid"), "BAD-REQ");
    assert_code(
        validate_route("DELETE", &format!("/v1/reminders/{ID}"), Some("{}"), "rid"),
        "BAD-REQ",
    );
    // Wrong method for an otherwise-known path.
    assert_code(validate_route("POST", "/v1/presence", None, "rid"), "BAD-REQ");
    assert_code(validate_route("GET", "/v1/rtc/sessions", None, "rid"), "BAD-REQ");
    // Bodies are allowed on POST/PUT routes.
    assert!(validate_route("POST", "/v2/auth/register", Some("{}"), "rid").is_ok());
    assert!(validate_route("PUT", "/v1/reminders", Some("{}"), "rid").is_ok());

    let oversized = "x".repeat(BODY_LIMIT_BYTES + 1);
    assert_code(
        validate_route("PUT", "/v1/presence", Some(&oversized), "rid"),
        "PAYLOAD-TOO-LARGE",
    );
    let exact = "x".repeat(BODY_LIMIT_BYTES);
    assert!(validate_route("PUT", "/v1/presence", Some(&exact), "rid").is_ok());
}

#[test]
fn error_codes_never_leak_addresses() {
    let codes = ["NET-01", "NET-02", "NET-03", "NET-04", "BAD-REQ", "PAYLOAD-TOO-LARGE"];
    for code in codes {
        let error = RelationProxyError::net(code, "abc123");
        assert_eq!(error.code, code);
        assert!(error.request_id.is_some());
        let text = format!("{} {}", error.message, error.request_id.clone().unwrap_or_default());
        for needle in ["http://", "https://", "119.91", "8787", "127.0.0.1", "://"] {
            assert!(!text.contains(needle), "{code} leaked {needle}: {text}");
        }
    }

    for error in [
        RelationProxyError::config("本机配置文件不可用"),
        RelationProxyError::auth("管理员口令不正确"),
        RelationProxyError::bad_request("abc123"),
        RelationProxyError::payload_too_large("abc123"),
    ] {
        let text = format!("{} {:?}", error.message, error.request_id);
        assert!(!text.contains("http://"));
        assert!(!text.contains("119.91.31.134"));
        assert!(!text.contains("8787"));
    }
}

#[test]
fn endpoint_is_https_only_unless_dev_loopback_switch() {
    assert_eq!(
        normalize_endpoint_with(" https://relations.example.com/ ", false).unwrap(),
        "https://relations.example.com"
    );
    // 生产口径：任何明文端点都拒绝。
    for bad in [
        "http://119.91.31.134:8787",
        "http://127.0.0.1:8787",
        "http://localhost:8787",
        "ftp://example.com",
        "https://example.com/path",
        "https://example.com?x=1",
        "https://example.com#frag",
        "https://user:pass@example.com",
        "https://",
        "",
        "https://example.com\r\nX: 1",
    ] {
        assert!(
            normalize_endpoint_with(bad, false).is_err(),
            "{bad} 在 HTTPS-only 口径下必须被拒绝"
        );
    }
    let too_long = format!("https://{}", "x".repeat(220));
    assert!(normalize_endpoint_with(&too_long, false).is_err());

    // 显式开发开关：只放行本机回环明文。
    assert_eq!(
        normalize_endpoint_with("http://127.0.0.1:8787", true).unwrap(),
        "http://127.0.0.1:8787"
    );
    assert_eq!(
        normalize_endpoint_with("http://[::1]:8787", true).unwrap(),
        "http://[::1]:8787"
    );
    assert!(normalize_endpoint_with("http://localhost:8787", true).is_ok());
    assert!(normalize_endpoint_with("http://10.0.0.5:8787", true).is_err());
    assert!(normalize_endpoint_with("http://119.91.31.134:8787", true).is_err());

    // 未配置端点：生产视为未配置，开发开关回落到本机 worker。
    let empty = RelationConfigFile::default();
    let unconfigured = effective_endpoint_with(&empty, false).unwrap_err();
    assert_eq!(unconfigured.code, "CONFIG-02");
    assert_eq!(
        effective_endpoint_with(&empty, true).unwrap(),
        "http://127.0.0.1:8787"
    );

    let https_config = RelationConfigFile {
        endpoint: Some("https://relations.example.com".to_string()),
        ..RelationConfigFile::default()
    };
    assert_eq!(
        effective_endpoint_with(&https_config, false).unwrap(),
        "https://relations.example.com"
    );

    // 配置文件里的明文端点在生产开关下被忽略，回落成未配置。
    let plaintext_config = RelationConfigFile {
        endpoint: Some("http://127.0.0.1:9999".to_string()),
        ..RelationConfigFile::default()
    };
    assert_eq!(
        effective_endpoint_with(&plaintext_config, false).unwrap_err().code,
        "CONFIG-02"
    );
    assert_eq!(
        effective_endpoint_with(&plaintext_config, true).unwrap(),
        "http://127.0.0.1:9999"
    );
}

#[test]
fn loopback_detection_covers_local_names_and_addresses() {
    for host in ["127.0.0.1", "127.1.2.3", "localhost", "LOCALHOST", "::1", "[::1]"] {
        assert!(is_loopback_host(host), "{host}");
    }
    for host in ["0.0.0.0", "10.0.0.1", "119.91.31.134", "example.com", ""] {
        assert!(!is_loopback_host(host), "{host}");
    }
}

#[test]
fn password_is_salted_hashed_and_reset_restores_first_run() {
    let path = temp_config("password");
    let mut gate = AdminGate::default();

    assert!(!load_config_strict(&path).unwrap().admin.is_some());
    let status = set_admin_password(&mut gate, &path, None, "strong-pass-1").unwrap();
    assert!(status.configured);

    let raw = fs::read_to_string(&path).unwrap();
    assert!(!raw.contains("strong-pass-1"), "plain password written to disk");
    assert!(raw.contains("saltHex"));
    assert!(raw.contains("sha256-iter-v1"));

    let config = load_config_strict(&path).unwrap();
    let credential = config.admin.as_ref().unwrap();
    assert!(credential.verify("strong-pass-1"));
    assert!(!credential.verify("wrong-pass"));

    let view = authenticate(&mut gate, &path, "strong-pass-1").unwrap();
    // 未配置端点时不会回显任何地址。
    assert!(effective_endpoint_from(&view).is_err());

    let ticket = gate.issue_ticket();
    let status = reset_admin_password(&mut gate, &path, &ticket).unwrap();
    assert!(!status.configured);
    assert!(load_config_strict(&path).unwrap().admin.is_none());
    assert!(authenticate(&mut gate, &path, "strong-pass-1").is_err());

    // 删除配置文件 = 回到首次运行：可以重新设置口令。
    let _ = fs::remove_file(&path);
    set_admin_password(&mut gate, &path, None, "second-pass-2").unwrap();
    assert!(load_config_strict(&path).unwrap().admin.is_some());
}

#[test]
fn five_wrong_passwords_lock_the_gate() {
    let path = temp_config("lockout");
    let mut gate = AdminGate::default();
    set_admin_password(&mut gate, &path, None, "lockout-pass").unwrap();

    for attempt in 1..=5 {
        let error = authenticate(&mut gate, &path, "wrong-pass").unwrap_err();
        assert_eq!(error.code, "AUTH-01", "attempt {attempt}");
    }
    assert!(gate.locked_for_seconds() > 0);
    let blocked = authenticate(&mut gate, &path, "lockout-pass").unwrap_err();
    assert_eq!(blocked.code, "AUTH-01");
    assert!(blocked.retry_after_seconds.unwrap() >= 1);
}

#[test]
fn ticket_gates_endpoint_and_password_management() {
    let path = temp_config("ticket");
    let mut gate = AdminGate::default();
    set_admin_password(&mut gate, &path, None, "ticket-pass").unwrap();
    let view = authenticate(&mut gate, &path, "ticket-pass").unwrap();

    assert!(change_endpoint_with_ticket(&mut gate, &path, "not-a-ticket", "https://relations.example.com").is_err());
    // 未知票据会立即作废当前管理员会话；重新解锁后再改端点。
    let refreshed = authenticate(&mut gate, &path, "ticket-pass").unwrap();
    assert!(effective_endpoint_from(&refreshed).is_err());
    let ticket = gate.issue_ticket();
    let endpoint = change_endpoint_with_ticket(
        &mut gate,
        &path,
        &ticket,
        "https://relations.example.com/",
    )
    .unwrap();
    assert_eq!(endpoint, "https://relations.example.com");
    let stored = load_config_lenient(&path);
    assert_eq!(stored.endpoint.as_deref(), Some("https://relations.example.com"));
    assert_eq!(
        effective_endpoint_from(&stored).unwrap(),
        "https://relations.example.com"
    );
    assert!(effective_endpoint_from(&view).is_err());

    // 生产口径拒绝明文端点，配置文件保持原值。
    let ticket = gate.issue_ticket();
    assert!(change_endpoint_with_ticket(&mut gate, &path, &ticket, "http://127.0.0.1:9999").is_err());
    assert_eq!(
        load_config_lenient(&path).endpoint.as_deref(),
        Some("https://relations.example.com")
    );

    assert!(reset_admin_password(&mut gate, &path, "not-a-ticket").is_err());
    authenticate(&mut gate, &path, "ticket-pass").unwrap();
    let ticket = gate.issue_ticket();
    let status = reset_admin_password(&mut gate, &path, &ticket).unwrap();
    assert!(!status.configured);
    assert!(gate.require_ticket(&ticket).is_err(), "ticket revoked after reset");
}

#[test]
fn token_and_header_values_are_constrained() {
    assert!(is_hex64(&"a".repeat(64)));
    assert!(!is_hex64(&"g".repeat(64)));
    assert!(!is_hex64("short"));

    assert_eq!(safe_header_value(Some("windows"), "unknown", 32), "windows");
    assert_eq!(safe_header_value(Some("bad header"), "unknown", 32), "unknown");
    assert_eq!(safe_header_value(Some("x\ny"), "unknown", 32), "unknown");
    assert_eq!(safe_header_value(None, "unknown", 32), "unknown");

    let rid = request_id();
    assert_eq!(rid.len(), 12);
    assert!(rid.bytes().all(|byte| hex_digit(byte).is_some()));
    assert_ne!(rid, request_id());
}
#[test]
fn soccer_routes_are_strictly_scoped() {
    let id = "33333333-3333-4333-8333-333333333333";
    for (method, path) in [
        ("POST", "/v1/soccer/matches".to_string()),
        ("GET", format!("/v1/soccer/matches/active?relation_id={id}")),
        ("GET", format!("/v1/soccer/matches/{id}")),
        ("POST", format!("/v1/soccer/matches/{id}/act")),
        ("POST", format!("/v1/soccer/matches/{id}/resign")),
        ("POST", format!("/v1/soccer/matches/{id}/accept")),
        ("POST", format!("/v1/soccer/matches/{id}/reject")),
        ("POST", format!("/v1/soccer/matches/{id}/cancel")),
    ] {
        assert!(validate_route(method, &path, None, "rid").is_ok(), "{method} {path}");
    }
    for (method, path) in [
        ("GET", "/v1/soccer/matches/active".to_string()),
        ("GET", format!("/v1/soccer/matches/active?relation_id={id}&x=1")),
        ("GET", "/v1/soccer/matches/active?relation_id=bad".to_string()),
        ("POST", format!("/v1/soccer/matches/{id}")),
        ("GET", format!("/v1/soccer/matches/{id}/act")),
        ("GET", format!("/v1/soccer/matches/{id}/accept")),
        ("POST", format!("/v1/soccer/matches/{id}/reject/extra")),
        ("POST", format!("/v1/soccer/matches/{id}/act?relation_id={id}")),
        ("GET", "/v1/soccer/leaderboard".to_string()),
        ("GET", format!("/v1/soccer/matches/{id}%2f..")),
    ] {
        assert!(validate_route(method, &path, None, "rid").is_err(), "{method} {path}");
    }
}

#[test]
fn t70_sync_and_chat_relay_routes_are_allowed_with_strict_queries() {
    let chat_id = "22222222-2222-4222-8222-222222222222";
    let ok_cases: Vec<(&str, String, Option<&str>)> = vec![
        ("POST", "/v1/sync/push".to_string(), Some("{}")),
        ("POST", "/v1/sync/todos/push".to_string(), Some("{}")),
        ("GET", "/v1/sync/pull".to_string(), None),
        ("GET", "/v1/sync/pull?since_seq=0".to_string(), None),
        ("GET", "/v1/sync/pull?since_seq=42&limit=50".to_string(), None),
        ("GET", "/v1/sync/pull?limit=100&since_seq=7".to_string(), None),
        ("GET", "/v1/sync/todos".to_string(), None),
        ("GET", "/v1/sync/todos?limit=200&since_seq=12".to_string(), None),
        ("GET", "/v1/sync/snapshot?todo_seq=0&manifest_seq=0".to_string(), None),
        ("GET", "/v1/sync/snapshot?manifest_seq=3&todo_seq=9".to_string(), None),
        ("GET", "/v1/sync/snapshot".to_string(), None),
        ("GET", "/v1/sync/mobile-manifest".to_string(), None),
        ("PUT", "/v1/sync/mobile-manifest".to_string(), Some("{\"entries\":[{\"id\":\"todo\"}]}")),
        ("GET", "/v1/sync/manifest".to_string(), None),
        ("PUT", "/v1/sync/manifest".to_string(), Some("{}")),
        ("DELETE", "/v1/sync/data".to_string(), None),
        ("DELETE", "/v1/sync/data?confirm=DELETE_CLOUD_SYNC_DATA".to_string(), None),
        ("POST", "/v1/chat-relay/messages".to_string(), Some("{\"text\":\"hi\"}")),
        ("GET", format!("/v1/chat-relay/messages/{chat_id}"), None),
        ("DELETE", format!("/v1/chat-relay/messages/{chat_id}"), None),
        ("POST", format!("/v1/chat-relay/messages/{chat_id}/ack"), None),
        ("POST", format!("/v1/chat-relay/messages/{chat_id}/ack"), Some("{}")),
        ("POST", "/v1/chat-relay/poll".to_string(), Some("{\"limit\":5}")),
        ("POST", "/v1/chat-relay/poll".to_string(), None),
        ("POST", "/v1/chat-relay/replies".to_string(), Some("{}")),
    ];
    for (method, path, body) in ok_cases {
        let route = validate_route(method, &path, body, "rid")
            .unwrap_or_else(|error| panic!("{method} {path} rejected: {}", error.code));
        assert_eq!(route.method.as_str(), method);
        assert!(route.label.starts_with(method));
    }

    let bad_cases: Vec<(&str, String, Option<&str>)> = vec![
        ("GET", "/v1/sync/push".to_string(), None),
        ("POST", "/v1/sync/pull".to_string(), None),
        ("PUT", "/v1/sync/push".to_string(), Some("{}")),
        ("DELETE", "/v1/sync/todos".to_string(), None),
        ("GET", "/v1/sync/todos/push".to_string(), None),
        ("POST", "/v1/sync/push?since_seq=1".to_string(), Some("{}")),
        ("POST", "/v1/sync/push?foo=bar".to_string(), Some("{}")),
        ("GET", "/v1/sync/pull?foo=1".to_string(), None),
        ("GET", "/v1/sync/pull?limit=5&limit=10".to_string(), None),
        ("GET", "/v1/sync/pull?since_seq=1&since_seq=2".to_string(), None),
        ("GET", "/v1/sync/pull?limit=0".to_string(), None),
        ("GET", "/v1/sync/pull?limit=201".to_string(), None),
        ("GET", "/v1/sync/pull?since_seq=-1".to_string(), None),
        ("GET", "/v1/sync/pull?since_seq=abc".to_string(), None),
        ("GET", "/v1/sync/pull?since_seq=".to_string(), None),
        ("GET", "/v1/sync/pull?since_seq=1&".to_string(), None),
        ("GET", "/v1/sync/pull?url=http://evil.example".to_string(), None),
        ("GET", "/v1/sync/pull?next=https%3A%2F%2Fevil.example".to_string(), None),
        ("GET", "/v1/sync/pull?since_seq=1&&limit=2".to_string(), None),
        ("GET", "/v1/sync/snapshot?foo=1".to_string(), None),
        ("GET", "/v1/sync/snapshot?todo_seq=1&todo_seq=2".to_string(), None),
        ("PUT", "/v1/sync/mobile-manifest?x=1".to_string(), Some("{}")),
        ("DELETE", "/v1/sync/data?confirm=yes".to_string(), None),
        ("DELETE", "/v1/sync/data?confirm=DELETE_CLOUD_SYNC_DATA&extra=1".to_string(), None),
        ("DELETE", "/v1/sync/data".to_string(), Some("{}")),
        ("GET", "/v1/sync/pull".to_string(), Some("{}")),
        ("GET", "/v1/chat-relay/poll".to_string(), None),
        ("GET", "/v1/chat-relay/replies".to_string(), None),
        ("GET", "/v1/chat-relay/messages/not-a-uuid".to_string(), None),
        ("POST", "/v1/chat-relay/messages/not-a-uuid/ack".to_string(), Some("{}")),
        ("PUT", format!("/v1/chat-relay/messages/{chat_id}/ack"), Some("{}")),
    ];
    for (method, path, body) in bad_cases {
        assert_code(validate_route(method, &path, body, "rid"), "BAD-REQ");
    }
    assert_code(
        validate_route("POST", "/v1/chat-relay/messages?x=1", Some("{}"), "rid"),
        "BAD-REQ",
    );
    // SSRF 与跨路由拼接一律拦截
    for path in [
        "/v1/sync/../chat-relay/poll",
        "/v1/sync//pull",
        "/v1/chat-relay",
        "/v1/chat-relay/",
        "//evil.example/v1/sync/pull",
        "/v1/sync/pull#frag",
    ] {
        assert_code(validate_route("GET", path, None, "rid"), "BAD-REQ");
    }
    let oversized = "x".repeat(BODY_LIMIT_BYTES + 1);
    assert_code(
        validate_route("POST", "/v1/chat-relay/replies", Some(&oversized), "rid"),
        "PAYLOAD-TOO-LARGE",
    );
}

#[test]
fn query_parser_rejects_duplicates_encoding_and_unsafe_chars() {
    assert!(parse_query_pairs("").is_none());
    assert!(parse_query_pairs("a").is_none());
    assert!(parse_query_pairs("=b").is_none());
    assert!(parse_query_pairs("a=").is_none());
    assert!(parse_query_pairs("a=1&a=2").is_none());
    assert!(parse_query_pairs("a=b%20c").is_none());
    assert!(parse_query_pairs("a=http://evil").is_none());
    assert!(parse_query_pairs("a=b@evil").is_none());
    assert!(parse_query_pairs("a=b?c").is_none());
    assert_eq!(
        parse_query_pairs("limit=50&since_seq=0").unwrap(),
        vec![("limit", "50"), ("since_seq", "0")]
    );
}

#[test]
fn beta_cleartext_endpoint_is_exact_origin_only_and_switchable() {
    for good in ["http://119.91.31.134:8787", "http://119.91.31.134:8787/", " http://119.91.31.134:8787 "] {
        assert_eq!(
            normalize_endpoint_with_policy(good, false, true).unwrap(),
            "http://119.91.31.134:8787"
        );
    }
    for bad in [
        "http://119.91.31.134",
        "http://119.91.31.134:80",
        "http://119.91.31.134:8788",
        "http://119.91.31.134:8787/v1",
        "http://119.91.31.134:8787?x=1",
        "http://119.91.31.134:8787#frag",
        "http://user:pass@119.91.31.134:8787",
        "http://user@119.91.31.134:8787",
        "http://119.91.31.135:8787",
        "http://119.91.31.134.:8787",
        "https://119.91.31.134:8787.evil.example",
    ] {
        assert!(
            normalize_endpoint_with_policy(bad, false, true).is_err(),
            "{bad} must be rejected even with beta switch on"
        );
    }
    // 关闭内测开关后必须立即拒绝；旧 2 参数接口与只开回环开关也不放行公网明文。
    assert!(normalize_endpoint_with_policy("http://119.91.31.134:8787", true, false).is_err());
    assert!(normalize_endpoint_with("http://119.91.31.134:8787", true).is_err());

    // effective_endpoint 在三参数策略下同样只在开内测开关时采纳精确内测地址。
    let cfg = RelationConfigFile {
        endpoint: Some("http://119.91.31.134:8787".to_string()),
        ..RelationConfigFile::default()
    };
    assert!(effective_endpoint_with_policy(&cfg, false, false).is_err());
    assert_eq!(
        effective_endpoint_with_policy(&cfg, false, true).unwrap(),
        "http://119.91.31.134:8787"
    );
}
