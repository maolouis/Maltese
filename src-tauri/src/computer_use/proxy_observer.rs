//! Test-only loopback observer. It never connects to an upstream.
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub struct TestProxy {
    address: SocketAddr,
    stop: Arc<AtomicBool>,
    state: Arc<AtomicU8>,
    thread: Option<JoinHandle<()>>,
}

impl TestProxy {
    pub fn start(authority: String) -> std::io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let address = listener.local_addr()?;
        let stop = Arc::new(AtomicBool::new(false));
        let state = Arc::new(AtomicU8::new(0));
        let should_stop = Arc::clone(&stop);
        let observation = Arc::clone(&state);
        let thread = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(60);
            let mut accepted = 0;
            while !should_stop.load(Ordering::Acquire)
                && accepted < 256
                && Instant::now() < deadline
            {
                match listener.accept() {
                    Ok((stream, peer)) if peer.ip().is_loopback() => {
                        accepted += 1;
                        let armed_at_accept = observation.load(Ordering::Acquire) != 0;
                        if reject_exact(stream, &authority) && armed_at_accept {
                            let _ = observation.fetch_update(
                                Ordering::AcqRel,
                                Ordering::Acquire,
                                |state| match state {
                                    1 => Some(2),
                                    2 => Some(3),
                                    _ => None,
                                },
                            );
                        }
                    }
                    Ok(_) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self {
            address,
            stop,
            state,
            thread: Some(thread),
        })
    }
    pub fn address(&self) -> SocketAddr {
        self.address
    }
    pub fn arm(&self) -> Result<(), &'static str> {
        self.state
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| "already_armed")
    }
    pub fn rejected_once(&self) -> bool {
        self.state.load(Ordering::Acquire) == 2
    }
}

fn reject_exact(mut stream: TcpStream, authority: &str) -> bool {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(40)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
    let deadline = Instant::now() + Duration::from_millis(300);
    let mut data = Vec::with_capacity(256);
    let mut chunk = [0u8; 512];
    while data.len() < 8192 && !data.ends_with(b"\r\n\r\n") && Instant::now() < deadline {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) if data.len() + n <= 8192 => data.extend_from_slice(&chunk[..n]),
            Ok(_) => break,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                continue
            }
            Err(_) => break,
        }
    }
    let exact = std::str::from_utf8(&data).ok().is_some_and(|text| {
        if !text.ends_with("\r\n\r\n") {
            return false;
        }
        let mut lines = text[..text.len() - 4].split("\r\n");
        if lines.next() != Some(format!("CONNECT {authority} HTTP/1.1").as_str()) {
            return false;
        }
        let mut host = None;
        for line in lines {
            let Some((name, value)) = line.split_once(':') else {
                return false;
            };
            if name.is_empty()
                || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                || value.bytes().any(|b| b < 32 && b != b'\t')
            {
                return false;
            }
            if name.eq_ignore_ascii_case("host") {
                if host.replace(value.trim()).is_some() {
                    return false;
                }
            }
        }
        host == Some(authority)
    });
    let denied = stream
        .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
        .is_ok();
    exact && denied
}

impl Drop for TestProxy {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[test]
fn only_complete_exact_connect_increments() {
    let proxy = TestProxy::start("unique.invalid:443".into()).unwrap();
    let mut premature = TcpStream::connect(proxy.address()).unwrap();
    premature
        .write_all(b"CONNECT unique.invalid:443 HTTP/1.1\r\nHost: unique.invalid:443\r\n\r\n")
        .unwrap();
    let mut ignored = Vec::new();
    premature.read_to_end(&mut ignored).unwrap();
    assert!(!proxy.rejected_once());
    proxy.arm().unwrap();
    let empty = TcpStream::connect(proxy.address()).unwrap();
    drop(empty);
    for request in [
        "CONNECT unrelated.invalid:443 HTTP/1.1\r\n\r\n",
        "GET https://unique.invalid/ HTTP/1.1\r\n\r\n",
        "CONNECT unique.invalid:443 HTTP/1.1\r\nHost: unique.invalid\r\n",
        "CONNECT unique.invalid:443 HTTP/1.1\r\nHost: unrelated.invalid:443\r\n\r\n",
        "CONNECT unique.invalid:443 HTTP/1.1\r\nHost: unique.invalid:443\r\nHost: unique.invalid:443\r\n\r\n",
        "CONNECT unique.invalid:443 HTTP/1.1\r\nnot-a-header\r\n\r\n",
    ] {
        let mut stream = TcpStream::connect(proxy.address()).unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let _ = stream.shutdown(std::net::Shutdown::Write);
        let mut bytes = Vec::new();
        let _ = stream.read_to_end(&mut bytes);
    }
    assert!(!proxy.rejected_once());
    let mut stream = TcpStream::connect(proxy.address()).unwrap();
    stream
        .write_all(b"CONNECT unique.invalid:443 HTTP/1.1\r\nHost: unique.invalid:443\r\n\r\n")
        .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    assert!(response.starts_with("HTTP/1.1 403"));
    let deadline = Instant::now() + Duration::from_secs(1);
    while !proxy.rejected_once() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(5));
    }
    assert!(proxy.rejected_once());
    let mut duplicate = TcpStream::connect(proxy.address()).unwrap();
    duplicate
        .write_all(b"CONNECT unique.invalid:443 HTTP/1.1\r\nHost: unique.invalid:443\r\n\r\n")
        .unwrap();
    let mut ignored = Vec::new();
    duplicate.read_to_end(&mut ignored).unwrap();
    let deadline = Instant::now() + Duration::from_secs(1);
    while proxy.rejected_once() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(5));
    }
    assert!(!proxy.rejected_once());
}
