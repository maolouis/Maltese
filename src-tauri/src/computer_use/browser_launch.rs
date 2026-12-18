//! Explicit Windows POC only; production browser launch remains unavailable.
//! ClosedProxy and Chromium flags do not constitute OS-enforced isolation.
use super::{
    browser_identity,
    proxy_observer::TestProxy,
    safe_dir,
    session_lifecycle::SessionLifecycle,
    session_watch::SessionWatch,
};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

struct BrowserPoc {
    lifecycle: SessionLifecycle,
    proxy: TestProxy,
    endpoint: browser_identity::DevToolsEndpoint,
    test_url: String,
}

impl BrowserPoc {
    async fn start(exe: &Path) -> Result<Self, &'static str> {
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
        let mut label = String::from("t58-");
        for _ in 0..4 {
            label.push_str(&format!(
                "{:08x}",
                windows::Security::Cryptography::CryptographicBuffer::GenerateRandomNumber()
                    .map_err(|_| "random_unavailable")?
            ));
        }
        let host = format!("{label}.invalid");
        let test_url = format!("https://{host}/");
        let proxy = TestProxy::start(format!("{host}:443")).map_err(|_| "proxy_unavailable")?;
        let profile = dirs.profile.to_str().ok_or("path_invalid")?;
        let cache = dirs.cache.to_str().ok_or("path_invalid")?;
        let exe_text = exe.to_str().ok_or("path_invalid")?;
        if [profile, cache, exe_text].iter().any(|s| s.contains('"')) {
            return Err("path_invalid");
        }
        let command = format!("\"{exe_text}\" --headless=new --disable-gpu --no-first-run --no-default-browser-check --disable-background-networking --disable-component-update --disable-sync --disable-extensions --disable-quic --remote-debugging-port=0 \"--user-data-dir={profile}\" \"--disk-cache-dir={cache}\" --proxy-server=http://{} \"--proxy-bypass-list=<-loopback>\" \"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost\" about:blank", proxy.address());
        let active_port_file = dirs.profile.join("DevToolsActivePort");
        let watch = SessionWatch::start(exe.as_os_str().to_os_string(), command.into())?;
        let mut lifecycle = SessionLifecycle::new(dirs, watch, None);
        let deadline = Instant::now() + Duration::from_secs(15);
        let endpoint = loop {
            if let Ok(text) = std::fs::read_to_string(&active_port_file) {
                if let Ok(endpoint) = browser_identity::parse_active_port(&text) {
                    if lifecycle.verify_listener(endpoint.port).is_ok() {
                        break endpoint;
                    }
                }
            }
            if Instant::now() >= deadline {
                return Err(match lifecycle.stop().await {
                    Ok(()) => "debug_endpoint_unverified",
                    Err(error) => error,
                });
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        Ok(Self {
            lifecycle,
            proxy,
            endpoint,
            test_url,
        })
    }
}

fn finish_watch(
    watch: &mut SessionWatch,
    outcome: Result<(), &'static str>,
) -> Result<(), &'static str> {
    if watch.stop_and_count()? != 0 {
        return Err("job_not_empty");
    }
    outcome
}

/// The launch chain closes through the same lifecycle stop as the offline
/// tests: transport first, then the owned job, then verified directory cleanup.
async fn finish_lifecycle(
    lifecycle: &mut SessionLifecycle,
    outcome: Result<(), &'static str>,
) -> Result<(), &'static str> {
    lifecycle.stop().await?;
    outcome
}

#[test]
fn failure_cleanup_stops_owned_process() {
    use windows::Win32::{
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };
    let exe = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
        .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe")
        .into_os_string();
    let command = format!(
        "\"{}\" -NoProfile -NonInteractive -Command \"Start-Sleep -Seconds 60\"",
        exe.to_string_lossy()
    );
    let _epoch = super::epoch_test_lock();
    let mut watch = SessionWatch::start(exe, command.into()).unwrap();
    let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, watch.pid).unwrap() };
    assert_eq!(
        finish_watch(&mut watch, Err("simulated_failure")),
        Err("simulated_failure")
    );
    let result = unsafe { WaitForSingleObject(process, 5000) };
    unsafe {
        let _ = CloseHandle(process);
    }
    assert_eq!(result, WAIT_OBJECT_0);
}

#[tokio::test]
#[ignore = "Starts a real isolated Edge process; run explicitly on the controlled Windows machine"]
async fn edge_headless_focus_job_and_cdp_poc() {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let edge = Path::new(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe");
    assert!(edge.is_file(), "Edge missing");
    let before = unsafe { GetForegroundWindow() };
    let mut browser = BrowserPoc::start(edge).await.expect("isolated Edge startup");
    let url = format!(
        "ws://127.0.0.1:{}{}",
        browser.endpoint.port, browser.endpoint.path
    );
    let outcome: Result<(), &'static str> = async {
        if unsafe { GetForegroundWindow() } != before {
            return Err("foreground_changed");
        }
        browser.lifecycle.verify_listener(browser.endpoint.port)?;
        let mut cdp = crate::cdp_transport::CdpTransport::connect(&url, Duration::from_secs(3))
            .await
            .map_err(|_| "cdp_connect_failed")?;
        browser.lifecycle.verify_listener(browser.endpoint.port)?;
        let result = cdp
            .request(
                "Browser.getVersion",
                serde_json::json!({}),
                Duration::from_secs(3),
            )
            .await
            .map_err(|_| "version_failed")?;
        if result.get("product").and_then(|v| v.as_str()).is_none() {
            return Err("version_missing");
        }
        let mut observer = super::cdp_observer::Observer::connect(&url).await?;
        browser.lifecycle.verify_listener(browser.endpoint.port)?;
        observer
            .observe_navigation(&browser.test_url, || browser.proxy.arm())
            .await?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while !browser.proxy.rejected_once() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        if !browser.proxy.rejected_once() {
            return Err("expected_connect_not_rejected_once");
        }
        if unsafe { GetForegroundWindow() } != before {
            return Err("foreground_changed");
        }
        browser.lifecycle.attach_transport(Box::new(cdp))?;
        Ok(())
    }
    .await;
    let outcome = finish_lifecycle(&mut browser.lifecycle, outcome).await;
    assert_eq!(
        unsafe { GetForegroundWindow() },
        before,
        "foreground changed after stop"
    );
    assert_eq!(outcome, Ok(()));
}
