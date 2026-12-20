//! Owned hidden process launched suspended and assigned to a kill-on-close job.
//! This is not a browser launcher or a filesystem/network sandbox.
use std::{ffi::OsStr, mem::size_of, os::windows::ffi::OsStrExt};
use windows::{
    core::{PCWSTR, PWSTR},
    Win32::{
        Foundation::{CloseHandle, HANDLE},
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
                JobObjectExtendedLimitInformation, QueryInformationJobObject,
                SetInformationJobObject, TerminateJobObject,
                JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Threading::{
                CreateProcessW, ResumeThread, TerminateProcess, CREATE_NO_WINDOW, CREATE_SUSPENDED,
                PROCESS_INFORMATION, STARTF_USESHOWWINDOW, STARTUPINFOW,
            },
        },
    },
};

pub struct OwnedJob {
    job: HANDLE,
    process: HANDLE,
    pub pid: u32,
}

impl OwnedJob {
    pub(super) fn process_handle(&self) -> HANDLE {
        self.process
    }
    pub(super) fn job_handle(&self) -> HANDLE {
        self.job
    }
    /// The application and command line must be constructed by trusted host code.
    /// No model, page or IPC entry point invokes this function.
    pub fn spawn_hidden(application: &OsStr, command_line: &OsStr) -> Result<Self, &'static str> {
        let app: Vec<u16> = application.encode_wide().chain(Some(0)).collect();
        let mut command: Vec<u16> = command_line.encode_wide().chain(Some(0)).collect();
        if app[..app.len() - 1].contains(&0) || command[..command.len() - 1].contains(&0) {
            return Err("invalid_command");
        }
        unsafe {
            let job = CreateJobObjectW(None, PCWSTR::null()).map_err(|_| "job_create_failed")?;
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .is_err()
            {
                let _ = CloseHandle(job);
                return Err("job_config_failed");
            }
            let mut startup = STARTUPINFOW::default();
            startup.cb = size_of::<STARTUPINFOW>() as u32;
            startup.dwFlags = STARTF_USESHOWWINDOW;
            startup.wShowWindow = 0;
            let mut info = PROCESS_INFORMATION::default();
            if CreateProcessW(
                PCWSTR(app.as_ptr()),
                Some(PWSTR(command.as_mut_ptr())),
                None,
                None,
                false,
                CREATE_SUSPENDED | CREATE_NO_WINDOW,
                None,
                PCWSTR::null(),
                &startup,
                &mut info,
            )
            .is_err()
            {
                let _ = CloseHandle(job);
                return Err("process_create_failed");
            }
            if AssignProcessToJobObject(job, info.hProcess).is_err() {
                let _ = TerminateProcess(info.hProcess, 1);
                let _ = CloseHandle(info.hThread);
                let _ = CloseHandle(info.hProcess);
                let _ = CloseHandle(job);
                return Err("job_assignment_failed");
            }
            if ResumeThread(info.hThread) == u32::MAX {
                let _ = TerminateJobObject(job, 1);
                let _ = CloseHandle(info.hThread);
                let _ = CloseHandle(info.hProcess);
                let _ = CloseHandle(job);
                return Err("resume_failed");
            }
            let _ = CloseHandle(info.hThread);
            Ok(Self {
                job,
                process: info.hProcess,
                pid: info.dwProcessId,
            })
        }
    }

    pub fn stop(&mut self) -> Result<(), &'static str> {
        unsafe { TerminateJobObject(self.job, 1).map_err(|_| "job_terminate_failed") }
    }

    pub(super) fn active_processes(&self) -> Result<u32, &'static str> {
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        unsafe {
            QueryInformationJobObject(
                Some(self.job),
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut _,
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                None,
            )
        }
        .map_err(|_| "job_query_failed")?;
        Ok(info.ActiveProcesses)
    }
}

impl Drop for OwnedJob {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.job);
            let _ = CloseHandle(self.process);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::{
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };

    fn test_child() -> OwnedJob {
        let executable = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe")
            .into_os_string();
        let line = format!(
            "\"{}\" -NoProfile -NonInteractive -Command \"Start-Sleep -Seconds 60\"",
            executable.to_string_lossy()
        );
        OwnedJob::spawn_hidden(&executable, OsStr::new(&line)).unwrap()
    }

    #[test]
    fn dropping_job_kills_owned_process() {
        let job = test_child();
        let witness = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, job.pid).unwrap() };
        drop(job);
        let result = unsafe { WaitForSingleObject(witness, 5000) };
        unsafe {
            let _ = CloseHandle(witness);
        }
        assert_eq!(result, WAIT_OBJECT_0);
    }

    #[test]
    fn emergency_stop_kills_owned_process() {
        let mut job = test_child();
        let witness = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, job.pid).unwrap() };
        job.stop().unwrap();
        let result = unsafe { WaitForSingleObject(witness, 5000) };
        unsafe {
            let _ = CloseHandle(witness);
        }
        assert_eq!(result, WAIT_OBJECT_0);
    }
}
