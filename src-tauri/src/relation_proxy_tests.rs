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
fn fifteen_frozen_endpoints_and_health_are_allowed() {
    let routes: Vec<(&str, String)> = vec![
        ("GET", "/health".to_string()),
        ("POST", "/v1/auth/register".to_string()),
        ("POST", "/v1/auth/refresh".to_string()),
        ("POST", "/v1/relations/invite".to_string()),
        ("POST", "/v1/relations/accept".to_string()),
        ("GET", "/v1/relations".to_string()),
        ("DELETE", format!("/v1/relations/{ID}")),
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
    assert_eq!(routes.len(), 16, "15 frozen endpoints + /health");
    for (method, path) in routes {
        let route = validate_route(method, &path, None, "test-rid")
            .unwrap_or_else(|error| panic!("{method} {path} rejected: {}", error.code));
        assert_eq!(route.method.as_str(), method);
        assert!(route.path.starts_with('/'));
        assert!(route.label.starts_with(method));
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
    assert!(validate_route("POST", "/v1/auth/register", Some("{}"), "rid").is_ok());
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
fn endpoint_normalization_rejects_unsafe_values() {
    assert_eq!(
        normalize_endpoint(" http://119.91.31.134:8787/ ").unwrap(),
        "http://119.91.31.134:8787"
    );
    assert_eq!(normalize_endpoint("https://example.com").unwrap(), "https://example.com");
    for bad in [
        "ftp://example.com",
        "http://example.com/path",
        "http://example.com?x=1",
        "http://example.com#frag",
        "http://user:pass@example.com",
        "http://",
        "",
        "http://example.com\r\nX: 1",
    ] {
        assert!(normalize_endpoint(bad).is_err(), "{bad}");
    }
    let too_long = format!("http://{}", "x".repeat(220));
    assert!(normalize_endpoint(&too_long).is_err());

    let mut config = RelationConfigFile {
        endpoint: Some("http://127.0.0.1:9999".to_string()),
        ..RelationConfigFile::default()
    };
    assert_eq!(effective_endpoint_from(&config), "http://127.0.0.1:9999");
    config.endpoint = Some("ftp://bad".to_string());
    assert_eq!(effective_endpoint_from(&config), DEFAULT_ENDPOINT);
    assert_eq!(DEFAULT_ENDPOINT, "http://119.91.31.134:8787");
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
    assert!(effective_endpoint_from(&view).starts_with("http://"));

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

    assert!(change_endpoint_with_ticket(&mut gate, &path, "not-a-ticket", "http://127.0.0.1:1").is_err());
    // 未知票据会立即作废当前管理员会话；重新解锁后再改端点。
    let refreshed = authenticate(&mut gate, &path, "ticket-pass").unwrap();
    assert!(effective_endpoint_from(&refreshed).starts_with("http://"));
    let ticket = gate.issue_ticket();
    let endpoint = change_endpoint_with_ticket(
        &mut gate,
        &path,
        &ticket,
        "http://127.0.0.1:9999/",
    )
    .unwrap();
    assert_eq!(endpoint, "http://127.0.0.1:9999");
    let stored = load_config_lenient(&path);
    assert_eq!(stored.endpoint.as_deref(), Some("http://127.0.0.1:9999"));
    assert_eq!(effective_endpoint_from(&stored), "http://127.0.0.1:9999");
    assert!(effective_endpoint_from(&view).starts_with("http://"));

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
