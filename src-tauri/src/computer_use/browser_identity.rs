//! Validation primitives for an owned browser debugging endpoint.
//! No caller uses these to connect or launch a browser yet.
use super::process_job::OwnedJob;
use std::{mem::size_of, net::Ipv4Addr};
use windows::{
    core::BOOL,
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE},
        NetworkManagement::IpHelper::{
            GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
        },
        System::{
            JobObjects::IsProcessInJob,
            Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        },
    },
};

pub struct DevToolsEndpoint {
    pub port: u16,
    pub path: String,
}

/// Exact Chromium format; a non-browser target or a malformed path is rejected.
pub fn parse_active_port(value: &str) -> Result<DevToolsEndpoint, &'static str> {
    let mut lines = value.lines();
    let port: u16 = lines
        .next()
        .ok_or("invalid_port")?
        .parse()
        .map_err(|_| "invalid_port")?;
    if port == 0 {
        return Err("invalid_port");
    }
    let path = lines.next().ok_or("invalid_path")?;
    let id = path
        .strip_prefix("/devtools/browser/")
        .ok_or("invalid_path")?;
    if id.len() != 36
        || id.chars().enumerate().any(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c != '-'
            } else {
                !c.is_ascii_hexdigit()
            }
        })
        || lines.next().is_some()
    {
        return Err("invalid_path");
    }
    Ok(DevToolsEndpoint {
        port,
        path: path.to_string(),
    })
}

/// Enumerate IPv4 TCP listeners, accepting exactly one loopback listener.
fn listener_pid(port: u16) -> Result<u32, &'static str> {
    let mut bytes = 0u32;
    unsafe {
        GetExtendedTcpTable(None, &mut bytes, false, 2, TCP_TABLE_OWNER_PID_LISTENER, 0);
    }
    if bytes < 4 || bytes > 16 * 1024 * 1024 {
        return Err("tcp_table_failed");
    }
    let mut buffer = vec![0u32; (bytes as usize + 3) / 4];
    let result = unsafe {
        GetExtendedTcpTable(
            Some(buffer.as_mut_ptr().cast()),
            &mut bytes,
            false,
            2,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    if result != 0 || bytes < 4 {
        return Err("tcp_table_failed");
    }
    let entries = buffer[0] as usize;
    if entries > (bytes as usize - 4) / size_of::<MIB_TCPROW_OWNER_PID>() {
        return Err("tcp_table_invalid");
    }
    let rows = unsafe {
        std::slice::from_raw_parts(
            buffer.as_ptr().add(1).cast::<MIB_TCPROW_OWNER_PID>(),
            entries,
        )
    };
    let matching: Vec<_> = rows
        .iter()
        .filter(|row| u16::from_be(row.dwLocalPort as u16) == port)
        .collect();
    if matching.len() != 1
        || Ipv4Addr::from(matching[0].dwLocalAddr.to_ne_bytes()) != Ipv4Addr::LOCALHOST
    {
        return Err("listener_mismatch");
    }
    Ok(matching[0].dwOwningPid)
}

fn creation_time(handle: HANDLE) -> Result<u64, &'static str> {
    let (mut created, mut exited, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) }
        .map_err(|_| "process_time_failed")?;
    Ok(((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64)
}

/// Strict subset of job membership: the listener must be the originally spawned
/// process, whose open handle prevents PID reuse. Verify table twice to narrow,
/// but not eliminate, the endpoint replacement race before a later connection.
pub fn verify_listener(job: &OwnedJob, port: u16) -> Result<(), &'static str> {
    if listener_pid(port)? != job.pid {
        return Err("listener_mismatch");
    }
    let opened = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, job.pid) }
        .map_err(|_| "process_open_failed")?;
    let result = (|| {
        let mut in_job = BOOL::default();
        unsafe { IsProcessInJob(opened, Some(job.job_handle()), &mut in_job) }
            .map_err(|_| "job_query_failed")?;
        if !in_job.as_bool() || creation_time(opened)? != creation_time(job.process_handle())? {
            return Err("process_mismatch");
        }
        if listener_pid(port)? != job.pid {
            return Err("listener_mismatch");
        }
        Ok(())
    })();
    unsafe {
        let _ = CloseHandle(opened);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn active_port_rejects_untrusted_paths_and_ports() {
        let good =
            parse_active_port("1234\n/devtools/browser/01234567-89ab-cdef-0123-456789abcdef\n")
                .unwrap();
        assert_eq!(good.port, 1234);
        assert!(good.path.starts_with("/devtools/browser/"));
        for value in [
            "0\n/devtools/browser/01234567-89ab-cdef-0123-456789abcdef",
            "123\n/devtools/page/foo",
            "123\n/devtools/browser/../../bad",
            "123\n/devtools/browser/01234567-89ab-cdef-0123-456789abcdef\nextra",
        ] {
            assert!(parse_active_port(value).is_err());
        }
    }

    #[test]
    fn listener_discovery_finds_exact_loopback_owner() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        assert_eq!(
            listener_pid(listener.local_addr().unwrap().port()),
            Ok(std::process::id())
        );
    }

    #[test]
    fn owned_job_listener_is_accepted_and_external_listener_rejected() {
        use std::{
            ffi::OsStr,
            fs,
            time::{Duration, Instant, SystemTime, UNIX_EPOCH},
        };
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let marker = std::env::temp_dir().join(format!(
            "t58-owned-listener-{}-{nonce}.txt",
            std::process::id()
        ));
        let escaped = marker.to_string_lossy().replace('\'', "''");
        let exe = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        let script = format!("$l=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0); $l.Start(); Set-Content -LiteralPath '{escaped}' -Value $l.LocalEndpoint.Port; Start-Sleep -Seconds 30");
        let command = format!(
            "\"{}\" -NoProfile -NonInteractive -Command \"{}\"",
            exe.display(),
            script
        );
        let mut job = OwnedJob::spawn_hidden(exe.as_os_str(), OsStr::new(&command)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let port: u16 = loop {
            if let Ok(text) = fs::read_to_string(&marker) {
                if let Ok(port) = text.trim().parse() {
                    break port;
                }
            }
            assert!(Instant::now() < deadline, "listener did not start");
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(verify_listener(&job, port).is_ok());
        let outsider = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        assert!(verify_listener(&job, outsider.local_addr().unwrap().port()).is_err());
        job.stop().unwrap();
    }
}
