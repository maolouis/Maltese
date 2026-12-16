//! Owned-process monitor prototype. Not exposed as a browser session or IPC.
use super::process_job::OwnedJob;
use std::{
    ffi::OsString,
    sync::mpsc::{self, Sender, SyncSender},
    thread::{self, JoinHandle},
    time::Duration,
};

enum WatchCommand {
    Stop,
    Verify(u16, SyncSender<Result<(), &'static str>>),
    StopAndCount(SyncSender<Result<u32, &'static str>>),
}

pub struct SessionWatch {
    stop: Sender<WatchCommand>,
    thread: Option<JoinHandle<()>>,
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
                    Ok(WatchCommand::StopAndCount(reply)) => {
                        let result = job.stop().and_then(|_| {
                            let deadline = std::time::Instant::now() + Duration::from_secs(5);
                            loop {
                                let count = job.active_processes()?;
                                if count == 0 || std::time::Instant::now() >= deadline {
                                    return Ok(count);
                                }
                                std::thread::sleep(Duration::from_millis(20));
                            }
                        });
                        let _ = reply.send(result);
                        return;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
            }
            let _ = job.stop();
        });
        match started.recv() {
            Ok(Ok(pid)) => Ok(Self {
                stop,
                thread: Some(thread),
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
        let _ = self.stop.send(WatchCommand::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }

    pub fn verify_listener(&self, port: u16) -> Result<(), &'static str> {
        let (send, recv) = mpsc::sync_channel(1);
        self.stop
            .send(WatchCommand::Verify(port, send))
            .map_err(|_| "watcher_stopped")?;
        recv.recv_timeout(Duration::from_secs(3))
            .map_err(|_| "watcher_stopped")?
    }

    pub fn stop_and_count(&mut self) -> Result<u32, &'static str> {
        let (send, recv) = mpsc::sync_channel(1);
        self.stop
            .send(WatchCommand::StopAndCount(send))
            .map_err(|_| "watcher_stopped")?;
        let result = recv
            .recv_timeout(Duration::from_secs(6))
            .map_err(|_| "watcher_stopped")?;
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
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
        let exe = std::env::var_os("COMSPEC").unwrap();
        let command = format!(
            "\"{}\" /d /c ping -n 60 127.0.0.1 >nul",
            exe.to_string_lossy()
        );
        (exe, command.into())
    }

    #[test]
    fn stale_epoch_cannot_start_process() {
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
    fn audit_failure_stops_running_process() {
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
        let script = format!("$p=Start-Process -FilePath $env:ComSpec -ArgumentList '/d','/c','ping -n 60 127.0.0.1 >nul' -PassThru; Set-Content -LiteralPath '{escaped}' -Value $p.Id; Wait-Process -Id $p.Id");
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
    fn epoch_change_stops_parent_and_child() {
        assert_tree_stopped("epoch");
    }
}
