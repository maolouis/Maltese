//! Explicit Windows POC only; production browser launch remains unavailable.
//! ClosedProxy and Chromium flags do not constitute OS-enforced isolation.
use super::{
    browser_identity,
    proxy::ClosedProxy,
    safe_dir::{self, CandidateDirs},
    session_watch::SessionWatch,
};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

struct BrowserPoc {
    _dirs: CandidateDirs,
    proxy: ClosedProxy,
    watch: SessionWatch,
    endpoint: browser_identity::DevToolsEndpoint,
}

impl BrowserPoc {
    fn start(exe: &Path) -> Result<Self, &'static str> {
        if !exe.is_file()
            || !crate::browser_discovery::supported_major(
                crate::browser_discovery::browser_major_version(exe),
                120,
            )
        {
            return Err("browser_unavailable_or_old");
        }
        let project = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .ok_or("project_unavailable")?
            .to_path_buf();
        let dirs = safe_dir::create_candidate(
            &std::env::temp_dir(),
            &project,
            &crate::paths::data_root(),
        )?;
        let proxy = ClosedProxy::start().map_err(|_| "proxy_unavailable")?;
        let profile = dirs.profile.to_str().ok_or("path_invalid")?;
        let cache = dirs.cache.to_str().ok_or("path_invalid")?;
        let exe_text = exe.to_str().ok_or("path_invalid")?;
        if [profile, cache, exe_text].iter().any(|s| s.contains('"')) {
            return Err("path_invalid");
        }
        let command = format!("\"{exe_text}\" --headless=new --disable-gpu --no-first-run --no-default-browser-check --disable-background-networking --disable-component-update --disable-sync --disable-extensions --disable-quic --remote-debugging-port=0 \"--user-data-dir={profile}\" \"--disk-cache-dir={cache}\" --proxy-server=http://{} \"--proxy-bypass-list=<-loopback>\" \"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost\" about:blank", proxy.address());
        let mut watch = SessionWatch::start(exe.as_os_str().to_os_string(), command.into())?;
        let deadline = Instant::now() + Duration::from_secs(15);
        let endpoint = loop {
            if let Ok(text) = std::fs::read_to_string(dirs.profile.join("DevToolsActivePort")) {
                if let Ok(endpoint) = browser_identity::parse_active_port(&text) {
                    if watch.verify_listener(endpoint.port).is_ok() {
                        break endpoint;
                    }
                }
            }
            if Instant::now() >= deadline {
                watch.stop();
                return Err("debug_endpoint_unverified");
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        Ok(Self {
            _dirs: dirs,
            proxy,
            watch,
            endpoint,
        })
    }
}

#[tokio::test]
#[ignore = "Starts a real isolated Edge process; run explicitly on the controlled Windows machine"]
async fn edge_headless_focus_job_and_cdp_poc() {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let edge = Path::new(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe");
    assert!(edge.is_file(), "Edge missing");
    let before = unsafe { GetForegroundWindow() };
    let mut browser = BrowserPoc::start(edge).expect("isolated Edge startup");
    assert_eq!(
        unsafe { GetForegroundWindow() },
        before,
        "foreground changed after startup"
    );
    browser
        .watch
        .verify_listener(browser.endpoint.port)
        .unwrap();
    let url = format!(
        "ws://127.0.0.1:{}{}",
        browser.endpoint.port, browser.endpoint.path
    );
    let mut cdp = crate::cdp_transport::CdpTransport::connect(&url, Duration::from_secs(3))
        .await
        .unwrap();
    browser
        .watch
        .verify_listener(browser.endpoint.port)
        .unwrap();
    let result = cdp
        .request(
            "Browser.getVersion",
            serde_json::json!({}),
            Duration::from_secs(3),
        )
        .await
        .unwrap();
    assert!(result.get("product").and_then(|v| v.as_str()).is_some());
    let before_rejections = browser.proxy.rejected_count();
    let _ = cdp
        .request(
            "Target.createTarget",
            serde_json::json!({"url":"https://t58-test.invalid/"}),
            Duration::from_secs(3),
        )
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while browser.proxy.rejected_count() == before_rejections && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        browser.proxy.rejected_count() > before_rejections,
        "reserved-domain request did not reach closed proxy"
    );
    assert_eq!(
        unsafe { GetForegroundWindow() },
        before,
        "foreground changed during CDP handshake"
    );
    cdp.close().await;
    assert_eq!(browser.watch.stop_and_count().unwrap(), 0);
    assert_eq!(
        unsafe { GetForegroundWindow() },
        before,
        "foreground changed after stop"
    );
}
