//! Test-only CDP correlation; no change to the shared production transport.
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

pub struct Observer {
    socket: Socket,
}

impl Observer {
    pub async fn connect(url: &str) -> Result<Self, &'static str> {
        let (socket, _) = tokio::time::timeout(Duration::from_secs(3), connect_async(url))
            .await
            .map_err(|_| "cdp_timeout")?
            .map_err(|_| "cdp_connect_failed")?;
        Ok(Self { socket })
    }

    async fn send(&mut self, value: Value) -> Result<(), &'static str> {
        self.socket
            .send(Message::Text(value.to_string().into()))
            .await
            .map_err(|_| "cdp_send_failed")
    }

    async fn next(&mut self) -> Result<Value, &'static str> {
        loop {
            let message = self
                .socket
                .next()
                .await
                .ok_or("cdp_closed")?
                .map_err(|_| "cdp_closed")?;
            if let Message::Text(text) = message {
                return serde_json::from_str(&text).map_err(|_| "cdp_invalid");
            }
        }
    }

    async fn call(
        &mut self,
        id: u64,
        method: &str,
        params: Value,
        session: Option<&str>,
    ) -> Result<Value, &'static str> {
        let mut payload = json!({"id":id, "method":method, "params":params});
        if let Some(session) = session {
            payload["sessionId"] = json!(session);
        }
        self.send(payload).await?;
        tokio::time::timeout(Duration::from_secs(3), async {
            for _ in 0..256 {
                let value = self.next().await?;
                if value["id"].as_u64() == Some(id)
                    && value.get("sessionId").and_then(Value::as_str) == session
                {
                    if value.get("error").is_some() {
                        return Err("cdp_error");
                    }
                    return Ok(value["result"].clone());
                }
            }
            Err("event_limit")
        })
        .await
        .map_err(|_| "cdp_timeout")?
    }

    /// Creates a fresh target, attaches one flattened session and watches a single
    /// document request. Events can arrive before the Page.navigate response.
    pub async fn observe_navigation(
        &mut self,
        url: &str,
        arm: impl FnOnce() -> Result<(), &'static str>,
    ) -> Result<(), &'static str> {
        let target = self
            .call(1, "Target.createTarget", json!({"url":"about:blank"}), None)
            .await?;
        let target = target["targetId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("missing_target")?
            .to_string();
        let attached = self
            .call(
                2,
                "Target.attachToTarget",
                json!({"targetId":target,"flatten":true}),
                None,
            )
            .await?;
        let session = attached["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("missing_session")?
            .to_string();
        self.call(3, "Network.enable", json!({}), Some(&session))
            .await?;
        arm()?;
        self.send(
            json!({"id":4,"sessionId":session,"method":"Page.navigate","params":{"url":url}}),
        )
        .await?;
        let mut matcher = NavigationMatcher::new(&session, url);
        tokio::time::timeout(Duration::from_secs(5), async {
            for _ in 0..256 {
                matcher.observe(&self.next().await?)?;
                if matcher.complete() {
                    return Ok(());
                }
            }
            Err("event_limit")
        })
        .await
        .map_err(|_| "cdp_timeout")?
    }
}

struct NavigationMatcher<'a> {
    session: &'a str,
    url: &'a str,
    request: Option<String>,
    request_frame: Option<String>,
    response_frame: Option<String>,
    failed: bool,
}
impl<'a> NavigationMatcher<'a> {
    fn new(session: &'a str, url: &'a str) -> Self {
        Self {
            session,
            url,
            request: None,
            request_frame: None,
            response_frame: None,
            failed: false,
        }
    }
    fn observe(&mut self, value: &Value) -> Result<(), &'static str> {
        if value.get("sessionId").and_then(Value::as_str) != Some(self.session) {
            return Ok(());
        }
        if value["id"].as_u64() == Some(4) {
            if value.get("error").is_some() {
                return Err("navigation_error");
            }
            let frame = value["result"]["frameId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("missing_frame")?;
            self.response_frame = Some(frame.to_string());
        }
        match value["method"].as_str() {
            Some("Network.requestWillBeSent")
                if value["params"]["request"]["url"].as_str() == Some(self.url)
                    && value["params"]["type"].as_str() == Some("Document") =>
            {
                if self.request.is_some() {
                    return Err("duplicate_request");
                }
                self.request = Some(
                    value["params"]["requestId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or("missing_request")?
                        .to_string(),
                );
                self.request_frame = Some(
                    value["params"]["frameId"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or("missing_frame")?
                        .to_string(),
                );
            }
            Some("Network.loadingFailed")
                if self
                    .request
                    .as_deref()
                    .is_some_and(|id| value["params"]["requestId"].as_str() == Some(id)) =>
            {
                if self.failed
                    || value["params"]["type"].as_str() != Some("Document")
                    || value["params"]["canceled"].as_bool() == Some(true)
                    || value["params"]["errorText"].as_str()
                        != Some("net::ERR_TUNNEL_CONNECTION_FAILED")
                {
                    return Err("invalid_failure");
                }
                self.failed = true;
            }
            _ => {}
        }
        Ok(())
    }
    fn complete(&self) -> bool {
        self.request.is_some()
            && self.failed
            && self.response_frame.is_some()
            && self.response_frame == self.request_frame
    }
}

#[test]
fn matches_events_before_navigation_response_and_rejects_wrong_identity() {
    let mut matcher = NavigationMatcher::new("session", "https://x.invalid/");
    matcher.observe(&json!({"sessionId":"other","method":"Network.requestWillBeSent","params":{"requestId":"r","frameId":"f","type":"Document","request":{"url":"https://x.invalid/"}}})).unwrap();
    matcher.observe(&json!({"sessionId":"session","method":"Network.loadingFailed","params":{"requestId":"r","type":"Document","errorText":"net::ERR_TUNNEL_CONNECTION_FAILED"}})).unwrap();
    assert!(!matcher.complete());
    matcher.observe(&json!({"sessionId":"session","method":"Network.requestWillBeSent","params":{"requestId":"r","frameId":"f","type":"Document","request":{"url":"https://x.invalid/"}}})).unwrap();
    matcher.observe(&json!({"sessionId":"other","method":"Network.loadingFailed","params":{"requestId":"r","type":"Document","errorText":"net::ERR_TUNNEL_CONNECTION_FAILED"}})).unwrap();
    matcher.observe(&json!({"sessionId":"session","method":"Network.loadingFailed","params":{"requestId":"wrong","type":"Document","errorText":"net::ERR_TUNNEL_CONNECTION_FAILED"}})).unwrap();
    assert!(!matcher.complete());
    matcher.observe(&json!({"sessionId":"session","method":"Network.loadingFailed","params":{"requestId":"r","type":"Document","errorText":"net::ERR_TUNNEL_CONNECTION_FAILED"}})).unwrap();
    assert!(!matcher.complete());
    matcher
        .observe(&json!({"sessionId":"session","id":4,"result":{"frameId":"f"}}))
        .unwrap();
    assert!(matcher.complete());
}

#[tokio::test]
async fn mock_cdp_events_before_response_are_correlated() {
    use tokio::net::TcpListener;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        for id in 1..=4u64 {
            let request = socket.next().await.unwrap().unwrap();
            let Message::Text(raw) = request else {
                panic!("unexpected frame")
            };
            let request: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(request["id"].as_u64(), Some(id));
            let mut send = Vec::new();
            match id {
                1 => send.push(json!({"id":1,"result":{"targetId":"target"}})),
                2 => {
                    assert_eq!(request["params"]["targetId"], "target");
                    send.push(json!({"id":2,"result":{"sessionId":"session"}}));
                }
                3 => send.push(json!({"id":3,"sessionId":"session","result":{}})),
                4 => {
                    send.push(json!({"sessionId":"wrong","method":"Network.loadingFailed","params":{"requestId":"r","type":"Document","errorText":"net::ERR_TUNNEL_CONNECTION_FAILED"}}));
                    send.push(json!({"sessionId":"session","method":"Network.requestWillBeSent","params":{"requestId":"r","frameId":"f","type":"Document","request":{"url":"https://x.invalid/"}}}));
                    send.push(json!({"sessionId":"session","method":"Network.loadingFailed","params":{"requestId":"r","type":"Document","errorText":"net::ERR_TUNNEL_CONNECTION_FAILED"}}));
                    send.push(json!({"id":4,"sessionId":"session","result":{"frameId":"f"}}));
                }
                _ => unreachable!(),
            }
            for value in send {
                socket
                    .send(Message::Text(value.to_string().into()))
                    .await
                    .unwrap();
            }
        }
    });
    let mut observer = Observer::connect(&format!("ws://{address}")).await.unwrap();
    assert_eq!(
        observer
            .observe_navigation("https://x.invalid/", || Ok(()))
            .await,
        Ok(())
    );
    server.await.unwrap();
}

#[test]
fn mismatched_frame_and_out_of_order_failure_do_not_complete() {
    let mut matcher = NavigationMatcher::new("s", "https://x.invalid/");
    matcher.observe(&json!({"sessionId":"s","method":"Network.loadingFailed","params":{"requestId":"r","type":"Document","errorText":"net::ERR_TUNNEL_CONNECTION_FAILED"}})).unwrap();
    matcher.observe(&json!({"sessionId":"s","method":"Network.requestWillBeSent","params":{"requestId":"r","frameId":"f","type":"Document","request":{"url":"https://x.invalid/"}}})).unwrap();
    matcher
        .observe(&json!({"sessionId":"s","id":4,"result":{"frameId":"different"}}))
        .unwrap();
    assert!(!matcher.complete());
}

#[test]
fn unrelated_failure_cannot_be_mistaken_for_proxy_rejection() {
    let mut matcher = NavigationMatcher::new("s", "https://x.invalid/");
    matcher.observe(&json!({"sessionId":"s","method":"Network.requestWillBeSent","params":{"requestId":"r","frameId":"f","type":"Document","request":{"url":"https://x.invalid/"}}})).unwrap();
    assert_eq!(matcher.observe(&json!({"sessionId":"s","method":"Network.loadingFailed","params":{"requestId":"r","type":"Document","errorText":"net::ERR_NAME_NOT_RESOLVED"}})), Err("invalid_failure"));
    assert!(!matcher.complete());
}

#[tokio::test]
async fn missing_failure_times_out_instead_of_succeeding() {
    use tokio::net::TcpListener;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        for id in 1..=4u64 {
            let _ = socket.next().await.unwrap().unwrap();
            let value = match id {
                1 => json!({"id":1,"result":{"targetId":"t"}}),
                2 => json!({"id":2,"result":{"sessionId":"s"}}),
                3 => json!({"id":3,"sessionId":"s","result":{}}),
                4 => json!({"id":4,"sessionId":"s","result":{"frameId":"f"}}),
                _ => unreachable!(),
            };
            socket
                .send(Message::Text(value.to_string().into()))
                .await
                .unwrap();
        }
        tokio::time::sleep(Duration::from_secs(6)).await;
    });
    let mut observer = Observer::connect(&format!("ws://{address}")).await.unwrap();
    assert_eq!(
        observer
            .observe_navigation("https://x.invalid/", || Ok(()))
            .await,
        Err("cdp_timeout")
    );
    server.abort();
}
