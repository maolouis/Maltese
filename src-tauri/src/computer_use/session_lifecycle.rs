//! Session lifecycle prototype for the closed computer-use feature.
//!
//! This module only wires existing in-process guards: it never launches a
//! browser, exposes IPC, or changes network policy.

use super::{policy::PolicyGate, safe_dir::CandidateDirs, session_watch::SessionWatch};
use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const ACTION_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const TRANSPORT_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

/// Minimal transport boundary. The only production implementation wraps the
/// existing CDP socket close with an explicit timeout.
pub trait SessionTransport: Send {
    fn close_transport<'a>(
        &'a mut self,
    ) -> Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send + 'a>>;
}

impl SessionTransport for crate::cdp_transport::CdpTransport {
    fn close_transport<'a>(
        &'a mut self,
    ) -> Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send + 'a>> {
        Box::pin(async move {
            self.close_bounded(TRANSPORT_CLOSE_TIMEOUT)
                .await
                .map_err(|error| match error {
                    crate::cdp_transport::TransportError::Timeout => "transport_close_timeout",
                    crate::cdp_transport::TransportError::Disconnected
                    | crate::cdp_transport::TransportError::InvalidResponse => {
                        "transport_close_failed"
                    }
                })
        })
    }
}

struct ActionState {
    accepting: bool,
    cancelled: bool,
    active: usize,
}

struct ActionGateInner {
    state: Mutex<ActionState>,
    cancel: tokio::sync::watch::Sender<bool>,
}

/// Tracks in-flight actions and synchronously rejects new ones after close.
#[derive(Clone)]
pub struct ActionGate {
    inner: Arc<ActionGateInner>,
}

impl ActionGate {
    pub fn new() -> Self {
        let (cancel, _) = tokio::sync::watch::channel(false);
        Self {
            inner: Arc::new(ActionGateInner {
                state: Mutex::new(ActionState {
                    accepting: true,
                    cancelled: false,
                    active: 0,
                }),
                cancel,
            }),
        }
    }

    pub fn begin(&self) -> Result<ActionLease, &'static str> {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.accepting {
            return Err("session_stopped");
        }
        state.active += 1;
        drop(state);
        Ok(ActionLease {
            inner: self.inner.clone(),
        })
    }

    pub fn close(&self) {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.accepting = false;
        if !state.cancelled {
            state.cancelled = true;
            let _ = self.inner.cancel.send_replace(true);
        }
    }

    async fn wait_drained(&self, timeout: Duration) -> Result<(), &'static str> {
        let deadline = Instant::now() + timeout;
        loop {
            let active = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .active;
            if active == 0 {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("action_stop_timeout");
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

pub struct ActionLease {
    inner: Arc<ActionGateInner>,
}

impl ActionLease {
    pub fn is_cancelled(&self) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .cancelled
    }

    pub async fn cancelled(&self) {
        let mut receiver = self.inner.cancel.subscribe();
        if *receiver.borrow() {
            return;
        }
        while receiver.changed().await.is_ok() {
            if *receiver.borrow() {
                return;
            }
        }
    }
}

impl Drop for ActionLease {
    fn drop(&mut self) {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.active = state.active.saturating_sub(1);
    }
}

/// Owns the pieces of one closed computer-use session. It is deliberately not
/// exposed to Tauri commands: production availability stays closed, so the
/// only construction sites are the test-only Edge POC launch chain in
/// `super::browser_launch` and the offline lifecycle tests.
pub struct SessionLifecycle {
    dirs: CandidateDirs,
    watch: SessionWatch,
    transport: Option<Box<dyn SessionTransport>>,
    policy: PolicyGate,
    actions: ActionGate,
    epoch: u64,
    action_drain_timeout: Duration,
    transport_close_timeout: Duration,
    result: Option<Result<(), &'static str>>,
    stopping: bool,
}

impl SessionLifecycle {
    pub fn new(
        dirs: CandidateDirs,
        watch: SessionWatch,
        transport: Option<Box<dyn SessionTransport>>,
    ) -> Self {
        Self {
            dirs,
            watch,
            transport,
            policy: PolicyGate::new(),
            actions: ActionGate::new(),
            epoch: crate::agent_permission::tier_epoch(),
            action_drain_timeout: ACTION_DRAIN_TIMEOUT,
            transport_close_timeout: TRANSPORT_CLOSE_TIMEOUT,
            result: None,
            stopping: false,
        }
    }

    /// Binds the transport once a connection exists. A second transport is
    /// rejected so a live connection cannot be overwritten before its bounded
    /// close has run.
    pub fn attach_transport(
        &mut self,
        transport: Box<dyn SessionTransport>,
    ) -> Result<(), &'static str> {
        if self.result.is_some() || self.stopping {
            return Err("session_stopped");
        }
        if self.transport.is_some() {
            return Err("transport_already_attached");
        }
        self.transport = Some(transport);
        Ok(())
    }

    /// Delegates listener ownership verification to the owned job watcher.
    pub fn verify_listener(&self, port: u16) -> Result<(), &'static str> {
        self.watch.verify_listener(port)
    }

    #[cfg(test)]
    pub(super) fn with_timeouts(mut self, action_drain: Duration, transport: Duration) -> Self {
        self.action_drain_timeout = action_drain;
        self.transport_close_timeout = transport;
        self
    }

    #[cfg(test)]
    pub(super) fn confirm_session_for_test(&mut self) -> Result<(), super::policy::GateError> {
        self.policy.confirm_session()
    }

    fn begin_stop_actions(&mut self) {
        self.stopping = true;
        self.policy.stop();
        self.actions.close();
    }

    /// Admit one action lease. Revocation, normal stop and emergency stop all
    /// close the same gate, so no new action can start once shutdown begins.
    pub fn admit_action(&mut self) -> Result<ActionLease, &'static str> {
        if self.result.is_some() || self.stopping {
            return Err("session_stopped");
        }
        if self.epoch != crate::agent_permission::tier_epoch() {
            self.begin_stop_actions();
            return Err("epoch_changed");
        }
        self.actions.begin()
    }

    /// Unified shutdown: reject new actions, cancel/drain in-flight actions,
    /// close the transport with a bound, stop the owned job and confirm it
    /// reaches zero, then reclaim only this session's verified empty dirs.
    /// Repeated calls return the cached result without repeating side effects.
    pub async fn stop(&mut self) -> Result<(), &'static str> {
        if let Some(result) = self.result {
            return result;
        }
        self.begin_stop_actions();
        let mut first_error: Option<&'static str> = None;

        if let Err(error) = self.actions.wait_drained(self.action_drain_timeout).await {
            first_error.get_or_insert(error);
        }

        if let Some(mut transport) = self.transport.take() {
            match tokio::time::timeout(self.transport_close_timeout, transport.close_transport())
                .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    first_error.get_or_insert(error);
                }
                Err(_) => {
                    first_error.get_or_insert("transport_close_timeout");
                }
            }
        }

        match self.watch.stop_and_count() {
            Ok(0) => {}
            Ok(_) => {
                first_error.get_or_insert("job_not_empty");
            }
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }

        if first_error.is_none() {
            if let Err(error) = self.dirs.cleanup() {
                first_error = Some(error);
            }
        }

        let result = match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        };
        self.result = Some(result);
        self.stopping = false;
        result
    }

    pub async fn emergency_stop(&mut self) -> Result<(), &'static str> {
        self.begin_stop_actions();
        self.stop().await
    }

    pub async fn revoke_and_stop(&mut self) -> Result<(), &'static str> {
        self.begin_stop_actions();
        self.stop().await
    }
}

impl Drop for SessionLifecycle {
    fn drop(&mut self) {
        self.policy.stop();
        self.actions.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        ffi::OsString,
        fs,
        os::windows::process::CommandExt,
        sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    };
    use windows::Win32::{
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };

    enum MockClose {
        Ok,
        Error(&'static str),
        Pending,
    }

    struct MockTransport {
        behavior: MockClose,
        closes: Arc<AtomicUsize>,
    }

    impl MockTransport {
        fn boxed(behavior: MockClose) -> (Box<dyn SessionTransport>, Arc<AtomicUsize>) {
            let closes = Arc::new(AtomicUsize::new(0));
            (
                Box::new(Self {
                    behavior,
                    closes: closes.clone(),
                }),
                closes,
            )
        }
    }

    impl SessionTransport for MockTransport {
        fn close_transport<'a>(
            &'a mut self,
        ) -> Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send + 'a>> {
            self.closes.fetch_add(1, Ordering::SeqCst);
            match self.behavior {
                MockClose::Ok => Box::pin(async { Ok(()) }),
                MockClose::Error(error) => Box::pin(async move { Err(error) }),
                MockClose::Pending => Box::pin(std::future::pending()),
            }
        }
    }

    fn isolated_base(label: &str) -> (std::path::PathBuf, std::path::PathBuf, std::path::PathBuf) {
        let base = std::env::temp_dir().join(format!("t58-life-{label}-{}", std::process::id()));
        fs::create_dir(&base).unwrap();
        let project = base.join("protected-project");
        let data = base.join("protected-data");
        fs::create_dir(&project).unwrap();
        fs::create_dir(&data).unwrap();
        (base, project, data)
    }

    fn sleep_args() -> (OsString, OsString) {
        let exe = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe")
            .into_os_string();
        let command = format!(
            "\"{}\" -NoProfile -NonInteractive -Command \"Start-Sleep -Seconds 60\"",
            exe.to_string_lossy()
        );
        (exe, command.into())
    }

    struct TestSession {
        session: SessionLifecycle,
        base: std::path::PathBuf,
        root: std::path::PathBuf,
        pid: u32,
    }

    fn build_session(
        label: &str,
        transport: Option<Box<dyn SessionTransport>>,
    ) -> TestSession {
        let (base, project, data) = isolated_base(label);
        let dirs = super::super::safe_dir::create_candidate(&base, &project, &data).unwrap();
        let root = dirs.root.clone();
        let (exe, command) = sleep_args();
        let watch = SessionWatch::start(exe, command).unwrap();
        let pid = watch.pid;
        TestSession {
            session: SessionLifecycle::new(dirs, watch, transport),
            base,
            root,
            pid,
        }
    }

    fn open_for_wait(pid: u32) -> windows::Win32::Foundation::HANDLE {
        unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid).unwrap() }
    }

    fn assert_exited(pid: u32, process: windows::Win32::Foundation::HANDLE) {
        let result = unsafe { WaitForSingleObject(process, 5000) };
        unsafe {
            let _ = CloseHandle(process);
        }
        assert_eq!(result, WAIT_OBJECT_0, "owned process {pid} did not exit");
    }

    enum StopMode {
        Normal,
        Emergency,
        Revoke,
    }

    async fn exercise_stop_mode(mode: StopMode) {
        let _epoch = crate::computer_use::epoch_test_lock();
        let label = match mode {
            StopMode::Normal => "normal",
            StopMode::Emergency => "emergency",
            StopMode::Revoke => "revoke",
        };
        let (transport, closes) = MockTransport::boxed(MockClose::Ok);
        let mut fixture = build_session(label, Some(transport));
        let process = open_for_wait(fixture.pid);
        let historical = fixture.base.join("historical-cache");
        fs::create_dir(&historical).unwrap();
        fs::write(historical.join("item"), b"old").unwrap();
        let sentinel = fixture.base.join("external-sentinel.txt");
        fs::write(&sentinel, b"keep").unwrap();
        let external_exe = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        let mut external = std::process::Command::new(external_exe)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 60",
            ])
            .creation_flags(0x08000000)
            .spawn()
            .unwrap();

        let lease = fixture.session.admit_action().unwrap();
        let cancelled = Arc::new(AtomicBool::new(false));
        let task_flag = cancelled.clone();
        let task = tokio::spawn(async move {
            lease.cancelled().await;
            assert!(lease.is_cancelled());
            task_flag.store(true, Ordering::SeqCst);
            drop(lease);
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        let result = match mode {
            StopMode::Normal => fixture.session.stop().await,
            StopMode::Emergency => fixture.session.emergency_stop().await,
            StopMode::Revoke => {
                crate::agent_permission::bump_epoch_for_test();
                assert_eq!(
                    fixture.session.admit_action().err(),
                    Some("epoch_changed")
                );
                fixture.session.revoke_and_stop().await
            }
        };

        assert_eq!(result, Ok(()));
        assert!(cancelled.load(Ordering::SeqCst), "in-flight action was not cancelled");
        task.await.unwrap();
        assert_eq!(
            fixture.session.admit_action().err(),
            Some("session_stopped")
        );
        assert_eq!(
            fixture.session.confirm_session_for_test(),
            Err(super::super::policy::GateError::Stopped)
        );
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_exited(fixture.pid, process);
        assert!(!fixture.root.exists(), "owned empty directories must be reclaimed");
        assert!(historical.join("item").is_file(), "historical cache must be untouched");
        assert_eq!(fs::read(&sentinel).unwrap(), b"keep");
        assert!(external.try_wait().unwrap().is_none(), "external process must survive");
        let _ = external.kill();
        let _ = external.wait();

        assert_eq!(fixture.session.stop().await, Ok(()));
        assert_eq!(closes.load(Ordering::SeqCst), 1, "repeated stop must be idempotent");
        assert!(!fixture.root.exists());
    }

    #[tokio::test]
    async fn normal_stop_does_full_lifecycle() {
        exercise_stop_mode(StopMode::Normal).await;
    }

    #[tokio::test]
    async fn emergency_stop_does_full_lifecycle() {
        exercise_stop_mode(StopMode::Emergency).await;
    }

    #[tokio::test]
    async fn revocation_does_full_lifecycle() {
        exercise_stop_mode(StopMode::Revoke).await;
    }

    async fn exercise_transport_failure(
        label: &str,
        behavior: MockClose,
        transport_timeout: Duration,
        expected: &'static str,
    ) {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (transport, closes) = MockTransport::boxed(behavior);
        let mut fixture = build_session(label, Some(transport));
        fixture.session = fixture
            .session
            .with_timeouts(Duration::from_millis(200), transport_timeout);
        let process = open_for_wait(fixture.pid);
        let result = fixture.session.stop().await;
        assert_eq!(result, Err(expected));
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_exited(fixture.pid, process);
        assert!(fixture.root.is_dir(), "transport failure must retain directories");
        assert!(fixture.root.join("downloads").is_dir());
        assert_eq!(
            fixture.session.admit_action().err(),
            Some("session_stopped")
        );
        assert_eq!(fixture.session.stop().await, Err(expected));
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn transport_error_retains_directories() {
        exercise_transport_failure(
            "transport-error",
            MockClose::Error("transport_close_failed"),
            Duration::from_millis(200),
            "transport_close_failed",
        )
        .await;
    }

    #[tokio::test]
    async fn transport_timeout_retains_directories() {
        exercise_transport_failure(
            "transport-timeout",
            MockClose::Pending,
            Duration::from_millis(30),
            "transport_close_timeout",
        )
        .await;
    }

    #[tokio::test]
    async fn action_drain_timeout_retains_directories_but_stops_job() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (transport, closes) = MockTransport::boxed(MockClose::Ok);
        let mut fixture = build_session("drain-timeout", Some(transport));
        fixture.session = fixture
            .session
            .with_timeouts(Duration::from_millis(30), Duration::from_millis(200));
        let process = open_for_wait(fixture.pid);
        let lease = fixture.session.admit_action().unwrap();
        assert_eq!(fixture.session.stop().await, Err("action_stop_timeout"));
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_exited(fixture.pid, process);
        assert!(fixture.root.is_dir());
        assert_eq!(fixture.session.stop().await, Err("action_stop_timeout"));
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.session.admit_action().err(), Some("session_stopped"));
        drop(lease);
    }

    #[tokio::test]
    async fn job_exit_failure_or_nonzero_count_retains_directories() {
        let _epoch = crate::computer_use::epoch_test_lock();
        for (label, watch, expected) in [
            (
                "job-timeout",
                SessionWatch::with_stop_result_for_test(Err("job_exit_timeout")),
                "job_exit_timeout",
            ),
            (
                "job-nonzero",
                SessionWatch::with_stop_result_for_test(Ok(1)),
                "job_not_empty",
            ),
        ] {
            let (base, project, data) = isolated_base(label);
            let dirs = super::super::safe_dir::create_candidate(&base, &project, &data).unwrap();
            let root = dirs.root.clone();
            let (transport, closes) = MockTransport::boxed(MockClose::Ok);
            let mut session = SessionLifecycle::new(dirs, watch, Some(transport));
            assert_eq!(session.stop().await, Err(expected));
            assert_eq!(closes.load(Ordering::SeqCst), 1);
            assert!(root.is_dir(), "unknown exit or nonzero count must retain dirs");
            assert_eq!(session.stop().await, Err(expected));
            assert_eq!(closes.load(Ordering::SeqCst), 1);
            assert_eq!(session.admit_action().err(), Some("session_stopped"));
        }
    }

    #[tokio::test]
    async fn nonempty_directory_is_retained_with_sentinel() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (transport, closes) = MockTransport::boxed(MockClose::Ok);
        let mut fixture = build_session("nonempty", Some(transport));
        let process = open_for_wait(fixture.pid);
        let sentinel = fixture.root.join("profile").join("sentinel");
        fs::write(&sentinel, b"keep").unwrap();
        assert_eq!(
            fixture.session.stop().await,
            Err("cleanup_not_empty_or_busy")
        );
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_exited(fixture.pid, process);
        assert_eq!(fs::read(&sentinel).unwrap(), b"keep");
        assert!(fixture.root.is_dir(), "root with non-empty child must be retained");
        assert_eq!(
            fixture.session.stop().await,
            Err("cleanup_not_empty_or_busy")
        );
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn changed_directory_identity_is_retained() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (transport, closes) = MockTransport::boxed(MockClose::Ok);
        let mut fixture = build_session("identity", Some(transport));
        let process = open_for_wait(fixture.pid);
        fixture.session.dirs.corrupt_first_identity_for_test();
        assert_eq!(
            fixture.session.stop().await,
            Err("cleanup_identity_mismatch")
        );
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_exited(fixture.pid, process);
        assert!(fixture.root.is_dir(), "identity-mismatched directory must be retained");
        assert_eq!(
            fixture.session.stop().await,
            Err("cleanup_identity_mismatch")
        );
        assert_eq!(closes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn concurrent_stop_is_idempotent() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (transport, closes) = MockTransport::boxed(MockClose::Ok);
        let fixture = build_session("concurrent", Some(transport));
        let root = fixture.root.clone();
        let process = open_for_wait(fixture.pid);
        let session = Arc::new(tokio::sync::Mutex::new(fixture.session));
        let first = session.clone();
        let second = session.clone();
        let one = tokio::spawn(async move { first.lock().await.stop().await });
        let two = tokio::spawn(async move { second.lock().await.stop().await });
        let (one, two) = tokio::join!(one, two);
        assert_eq!(one.unwrap(), Ok(()));
        assert_eq!(two.unwrap(), Ok(()));
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_exited(fixture.pid, process);
        assert!(!root.exists());
    }

    #[tokio::test]
    async fn transport_attached_after_start_is_closed_on_stop() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let mut fixture = build_session("attach-transport", None);
        let process = open_for_wait(fixture.pid);
        let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let probe_port = probe.local_addr().unwrap().port();
        drop(probe);
        assert_eq!(
            fixture.session.verify_listener(probe_port),
            Err("listener_mismatch")
        );
        let (transport, closes) = MockTransport::boxed(MockClose::Ok);
        assert_eq!(fixture.session.attach_transport(transport), Ok(()));
        let (extra, extra_closes) = MockTransport::boxed(MockClose::Ok);
        assert_eq!(
            fixture.session.attach_transport(extra),
            Err("transport_already_attached")
        );
        assert_eq!(fixture.session.stop().await, Ok(()));
        assert_eq!(closes.load(Ordering::SeqCst), 1);
        assert_eq!(extra_closes.load(Ordering::SeqCst), 0);
        assert_exited(fixture.pid, process);
        assert!(!fixture.root.exists(), "owned empty directories must be reclaimed");
        let (late, late_closes) = MockTransport::boxed(MockClose::Ok);
        assert_eq!(
            fixture.session.attach_transport(late),
            Err("session_stopped")
        );
        assert_eq!(late_closes.load(Ordering::SeqCst), 0);
        assert_eq!(
            fixture.session.verify_listener(probe_port),
            Err("watcher_stopped")
        );
    }

    #[tokio::test]
    async fn cdp_transport_adapter_closes_loopback_socket() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            use futures_util::StreamExt;
            while let Some(message) = socket.next().await {
                if matches!(message, Ok(tokio_tungstenite::tungstenite::Message::Close(_)) | Err(_)) {
                    break;
                }
            }
            let _ = socket.close(None).await;
        });
        let mut transport = crate::cdp_transport::CdpTransport::connect(
            &format!("ws://{address}"),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            SessionTransport::close_transport(&mut transport),
        )
        .await
        .unwrap();
        assert_eq!(result, Ok(()));
        server.await.unwrap();
    }
}