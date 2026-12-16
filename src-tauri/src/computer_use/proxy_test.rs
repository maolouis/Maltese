//! Test-only, one-request loopback proxy fixture. Never compiled into production.
//! It is deliberately not an OS-enforced network boundary.
use std::{
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    thread,
    time::Duration,
};

use super::network::{NetworkPolicy, ResolutionPin};

fn serve_once(listener: TcpListener, expected_host: &'static str, target: SocketAddr) {
    let (mut client, _) = listener.accept().unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut request = Vec::new();
    let mut byte = [0u8; 1];
    while request.len() < 8192 && !request.ends_with(b"\r\n\r\n") {
        if client.read_exact(&mut byte).is_err() {
            return;
        }
        request.push(byte[0]);
    }
    let Ok(request) = std::str::from_utf8(&request) else {
        return;
    };
    let Some(first) = request.lines().next() else {
        return;
    };
    let parts: Vec<_> = first.split_whitespace().collect();
    let allowed = parts.len() == 3
        && parts[0] == "CONNECT"
        && parts[2] == "HTTP/1.1"
        && parts[1] == format!("{expected_host}:443")
        && target.ip() == IpAddr::V4(Ipv4Addr::LOCALHOST);
    if !allowed {
        let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
    }
    let Ok(mut upstream) = TcpStream::connect_timeout(&target, Duration::from_secs(3)) else {
        return;
    };
    let _ = upstream.set_read_timeout(Some(Duration::from_secs(3)));
    if client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .is_err()
    {
        return;
    }
    let mut payload = [0u8; 512];
    let Ok(count) = client.read(&mut payload) else {
        return;
    };
    if upstream.write_all(&payload[..count]).is_err() {
        return;
    }
    if let Ok(count) = upstream.read(&mut payload) {
        let _ = client.write_all(&payload[..count]);
    }
}

#[test]
fn loopback_proxy_connect_allows_only_explicit_mock_target() {
    let upstream = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let target = upstream.local_addr().unwrap();
    let mock = thread::spawn(move || {
        let (mut socket, _) = upstream.accept().unwrap();
        let mut data = [0; 4];
        socket.read_exact(&mut data).unwrap();
        assert_eq!(&data, b"ping");
        socket.write_all(b"pong").unwrap();
    });
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let proxy = listener.local_addr().unwrap();
    let server = thread::spawn(move || serve_once(listener, "mock.example", target));
    let mut client = TcpStream::connect(proxy).unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    client
        .write_all(b"CONNECT mock.example:443 HTTP/1.1\r\nHost: mock.example:443\r\n\r\n")
        .unwrap();
    let mut response = [0; 39];
    client.read_exact(&mut response).unwrap();
    assert_eq!(&response, b"HTTP/1.1 200 Connection Established\r\n\r\n");
    client.write_all(b"ping").unwrap();
    let mut data = [0; 4];
    client.read_exact(&mut data).unwrap();
    assert_eq!(&data, b"pong");
    server.join().unwrap();
    mock.join().unwrap();
}

#[test]
fn loopback_proxy_rejects_unlisted_connect_and_plain_http() {
    for request in [
        "CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n",
        "CONNECT evil.example:443 HTTP/1.1\r\n\r\n",
        "GET http://mock.example/ HTTP/1.1\r\n\r\n",
    ] {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            serve_once(
                listener,
                "mock.example",
                SocketAddr::from(([127, 0, 0, 1], 9)),
            )
        });
        let mut client = TcpStream::connect(addr).unwrap();
        client.write_all(request.as_bytes()).unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 403"));
        server.join().unwrap();
    }
}

#[test]
fn real_policy_still_denies_loopback_and_rebinding() {
    let mut policy = NetworkPolicy::default();
    policy.allow("mock.example", 443).unwrap();
    assert!(policy.check_url("https://mock.example/").is_ok());
    for scheme in ["http", "file", "data", "javascript", "chrome", "edge"] {
        assert!(policy
            .check_url(&format!("{scheme}://mock.example/"))
            .is_err());
    }
    let ip = |s: &str| s.parse().unwrap();
    for address in ["127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.0.1"] {
        assert!(ResolutionPin::new([ip(address)]).is_err());
    }
    let pin = ResolutionPin::new([ip("1.1.1.1")]).unwrap();
    assert!(pin.verify([ip("127.0.0.1")]).is_err());
}
