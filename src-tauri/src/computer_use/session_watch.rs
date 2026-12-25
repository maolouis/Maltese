//! Owned-process monitor prototype. Not exposed as a browser session or IPC.
use super::process_job::OwnedJob;
use std::{
    ffi::OsString,
    sync::mpsc::{self, Receiver, Sender, SyncSender},
    thread::{self, JoinHandle},
    time::Duration,
};

enum WatchCommand {
    Stop,
    Verify(u16, SyncSender<Result<(), &'static str>>),
}

pub struct SessionWatch {
    stop: Sender<WatchCommand>,
    thread: Option<JoinHandle<()>>,
    completion: Receiver<Result<u32, &'static str>>,
    result: Option<Result<u32, &'static str>>,
    pub pid: u32,
}

impl SessionWatch {
    /// Captures the permission epoch before launching. Any epoch change stops the job.
    /// This prototype polls every 20 ms and cannot undo already accepted side effects.
    pub fn start(application: OsString, command: OsString) -> Result<Self, &'static str> {
        Self::start_at_epoch(application, command, crate::agent_permission::tier_epoch())
    }

    fn start_at_epoch(
        application: OsString,
        command: OsString,
        epoch: u64,
    ) -> Result<Self, &'static str> {
        let (stop, receiver) = mpsc::channel();
        let (ready, started) = mpsc::sync_channel(1);
        let (finished, completion) = mpsc::sync_channel(1);
        let thread = thread::spawn(move || {
            if crate::agent_permission::tier_epoch() != epoch {
                let _ = ready.send(Err("epoch_changed"));
                return;
            }
            let mut job = match OwnedJob::spawn_hidden(&application, &command) {
                Ok(job) => job,
                Err(error) => {
                    let _ = ready.send(Err(error));
                    return;
                }
            };
            if ready.send(Ok(job.pid)).is_err() {
                let _ = job.stop();
                return;
            }
            loop {
                if crate::agent_permission::tier_epoch() != epoch {
                    break;
                }
                match receiver.recv_timeout(Duration::from_millis(20)) {
                    Ok(WatchCommand::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    Ok(WatchCommand::Verify(port, reply)) => {
                        let _ = reply.send(super::browser_identity::verify_listener(&job, port));
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
            let result = job
                .stop()
                .and_then(|_| wait_for_zero(Duration::from_secs(5), || job.active_processes()));
            let _ = finished.send(result);
        });
        match started.recv() {
            Ok(Ok(pid)) => Ok(Self {
                stop,
                thread: Some(thread),
                completion,
                result: None,
                pid,
            }),
            Ok(Err(error)) => {
                let _ = thread.join();
                Err(error)
            }
            Err(_) => {
                let _ = thread.join();
                Err("watcher_failed")
            }
        }
    }

    pub fn stop(&mut self) {
        let _ = self.stop_and_count();
    }

    pub fn verify_listener(&self, port: u16) -> Result<(), &'static str> {
        let (send, recv) = mpsc::sync_channel(1);
        self.stop
            .send(WatchCommand::Verify(port, send))
            .map_err(|_| "watcher_stopped")?;
        recv.recv_timeout(Duration::from_secs(3))
            .map_err(|_| "watcher_stopped")?
    }

    #[cfg(test)]
    pub(super) fn with_stop_result_for_test(result: Result<u32, &'static str>) -> Self {
        let (stop, _) = mpsc::channel();
        let (sender, completion) = mpsc::sync_channel(1);
        sender.send(result).unwrap();
        Self {
            stop,
            thread: None,
            completion,
            result: None,
            pid: 0,
        }
    }

    pub fn stop_and_count(&mut self) -> Result<u32, &'static str> {
        if let Some(result) = self.result {
            return result;
        }
        let _ = self.stop.send(WatchCommand::Stop);
        let result = match self.completion.recv_timeout(Duration::from_secs(6)) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => Err("watcher_timeout"),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("watcher_stopped"),
        };
        if result != Err("watcher_timeout") {
            if let Some(thread) = self.thread.take() {
                if thread.join().is_err() {
                    self.result = Some(Err("watcher_failed"));
                    return Err("watcher_failed");
                }
            }
        }
        self.result = Some(result);
        result
    }

    /// Propagate audit failures to the owner of the job without recording error text.
    /// Callers must use this before executing any action; the service integration
    /// that would invoke it does not yet exist.
    pub fn audit_result<T, E>(&mut self, result: Result<T, E>) -> Result<T, &'static str> {
        match result {
            Ok(value) => Ok(value),
            Err(_) => {
                self.stop();
                Err("audit_unavailable")
            }
        }
    }
}

fn wait_for_zero(
    timeout: Duration,
    mut query: impl FnMut() -> Result<u32, &'static str>,
) -> Result<u32, &'static str> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let count = query()?;
        if count == 0 {
            return Ok(0);
        }
        if std::time::Instant::now() >= deadline {
            return Err("job_exit_timeout");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

impl Drop for SessionWatch {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::{
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };

    fn args() -> (OsString, OsString) {
        let exe = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe")
            .into_os_string();
        let command = format!(
            "\"{}\" -NoProfile -NonInteractive -Command \"Start-Sleep -Seconds 60\"",
            exe.to_string_lossy()
        );
        (exe, command.into())
    }

    #[test]
    fn stale_epoch_cannot_start_process() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (exe, command) = args();
        assert!(SessionWatch::start_at_epoch(
            exe,
            command,
            crate::agent_permission::tier_epoch().wrapping_sub(1)
        )
        .is_err());
    }

    #[test]
    fn emergency_stop_joins_watcher_and_stops_process() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (exe, command) = args();
        let mut watch = SessionWatch::start(exe, command).unwrap();
        let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, watch.pid).unwrap() };
        watch.stop();
        let result = unsafe { WaitForSingleObject(process, 5000) };
        unsafe {
            let _ = CloseHandle(process);
        }
        assert_eq!(result, WAIT_OBJECT_0);
    }

    #[test]
    fn real_epoch_change_stops_running_process() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (exe, command) = args();
        let mut watch = SessionWatch::start(exe, command).unwrap();
        let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, watch.pid).unwrap() };
        crate::agent_permission::bump_epoch_for_test();
        let result = unsafe { WaitForSingleObject(process, 5000) };
        watch.stop();
        unsafe {
            let _ = CloseHandle(process);
        }
        assert_eq!(result, WAIT_OBJECT_0);
    }

    #[test]
    fn revoked_epoch_retains_verified_exit_result() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (exe, command) = args();
        let mut watch = SessionWatch::start(exe, command).unwrap();
        let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, watch.pid).unwrap() };
        crate::agent_permission::bump_epoch_for_test();
        assert_eq!(unsafe { WaitForSingleObject(process, 5000) }, WAIT_OBJECT_0);
        unsafe {
            let _ = CloseHandle(process);
        }
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(watch.stop_and_count(), Ok(0));
        assert_eq!(watch.stop_and_count(), Ok(0));
    }

    #[test]
    fn query_failure_and_timeout_never_prove_exit() {
        assert_eq!(
            wait_for_zero(Duration::ZERO, || Err("job_query_failed")),
            Err("job_query_failed")
        );
        assert_eq!(
            wait_for_zero(Duration::ZERO, || Ok(1)),
            Err("job_exit_timeout")
        );
        assert_eq!(wait_for_zero(Duration::ZERO, || Ok(0)), Ok(0));
        for error in ["job_query_failed", "job_exit_timeout"] {
            let (stop, _) = mpsc::channel();
            let (sender, completion) = mpsc::sync_channel(1);
            sender.send(Err(error)).unwrap();
            let mut watch = SessionWatch {
                stop,
                thread: None,
                completion,
                result: None,
                pid: 0,
            };
            assert_eq!(watch.stop_and_count(), Err(error));
            assert_eq!(watch.stop_and_count(), Err(error));
        }
    }

    #[test]
    fn stopping_owned_job_does_not_stop_external_process() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let exe = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        use std::os::windows::process::CommandExt;
        let mut external = std::process::Command::new(exe)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 60",
            ])
            .creation_flags(0x08000000)
            .spawn()
            .unwrap();
        let (exe, command) = args();
        let mut watch = SessionWatch::start(exe, command).unwrap();
        let result = watch.stop_and_count();
        let repeated = watch.stop_and_count();
        let still_running = external.try_wait().unwrap().is_none();
        let _ = external.kill();
        let _ = external.wait();
        assert_eq!(result, Ok(0));
        assert_eq!(repeated, result);
        assert!(still_running);
    }

    #[test]
    fn audit_failure_stops_running_process() {
        let _epoch = crate::computer_use::epoch_test_lock();
        let (exe, command) = args();
        let mut watch = SessionWatch::start(exe, command).unwrap();
        let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, watch.pid).unwrap() };
        assert_eq!(
            watch.audit_result::<(), _>(Err("sensitive error")),
            Err("audit_unavailable")
        );
        let result = unsafe { WaitForSingleObject(process, 5000) };
        unsafe {
            let _ = CloseHandle(process);
        }
        assert_eq!(result, WAIT_OBJECT_0);
    }

    fn assert_tree_stopped(mode: &str) {
        let _epoch = crate::computer_use::epoch_test_lock();
        use std::{
            fs,
            time::{Instant, SystemTime, UNIX_EPOCH},
        };
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let marker = std::env::temp_dir().join(format!(
            "maltese-t58-child-{}-{nonce}.txt",
            std::process::id()
        ));
        let escaped = marker.to_string_lossy().replace('\'', "''");
        let exe = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        let script = format!("$psi=New-Object System.Diagnostics.ProcessStartInfo; $psi.FileName=(Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'); $psi.Arguments='-NoProfile -NonInteractive -Command ''Start-Sleep -Seconds 60'''; $psi.UseShellExecute=$false; $psi.CreateNoWindow=$true; $psi.WindowStyle=[System.Diagnostics.ProcessWindowStyle]::Hidden; $p=[System.Diagnostics.Process]::Start($psi); Set-Content -LiteralPath '{escaped}' -Value $p.Id; $p.WaitForExit()");
        let command = format!(
            "\"{}\" -NoProfile -NonInteractive -Command \"{}\"",
            exe.display(),
            script
        );
        let mut watch = SessionWatch::start(exe.into_os_string(), command.into()).unwrap();
        let parent = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, watch.pid).unwrap() };
        let deadline = Instant::now() + Duration::from_secs(10);
        let child_pid: u32 = loop {
            if let Ok(text) = fs::read_to_string(&marker) {
                if let Ok(pid) = text.trim().parse() {
                    break pid;
                }
            }
            assert!(Instant::now() < deadline, "child did not start");
            std::thread::sleep(Duration::from_millis(20));
        };
        let child = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, child_pid).unwrap() };
        match mode {
            "audit" => assert_eq!(
                watch.audit_result::<(), _>(Err(())),
                Err("audit_unavailable")
            ),
            "stop" => watch.stop(),
            "normal" => assert_eq!(watch.stop_and_count(), Ok(0)),
            "epoch" => crate::agent_permission::bump_epoch_for_test(),
            _ => unreachable!(),
        }
        let parent_result = unsafe { WaitForSingleObject(parent, 5000) };
        let child_result = unsafe { WaitForSingleObject(child, 5000) };
        unsafe {
            let _ = CloseHandle(parent);
            let _ = CloseHandle(child);
        }
        assert_eq!(parent_result, WAIT_OBJECT_0);
        assert_eq!(child_result, WAIT_OBJECT_0);
        assert_eq!(watch.stop_and_count(), Ok(0));
        assert_eq!(watch.stop_and_count(), Ok(0));
    }

    #[test]
    fn audit_failure_stops_parent_and_child() {
        assert_tree_stopped("audit");
    }

    #[test]
    fn emergency_stop_stops_parent_and_child() {
        assert_tree_stopped("stop");
    }

    #[test]
    fn normal_stop_confirms_parent_and_child() {
        assert_tree_stopped("normal");
    }

    #[test]
    fn epoch_change_stops_parent_and_child() {
        assert_tree_stopped("epoch");
    }
}
