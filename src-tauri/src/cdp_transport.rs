//! Serial CDP WebSocket transport. It never selects or activates a target.
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

#[derive(Debug, PartialEq, Eq)]
pub enum TransportError {
    Timeout,
    Disconnected,
    InvalidResponse,
}

pub struct CdpTransport {
    socket: WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
    next_id: u64,
}

impl CdpTransport {
    pub async fn close(&mut self) {
        let _ = self.socket.close(None).await;
    }

    /// Close the socket with an explicit bound so a wedged peer cannot hide
    /// whether the transport was actually released.
    pub async fn close_bounded(&mut self, timeout: Duration) -> Result<(), TransportError> {
        tokio::time::timeout(timeout, self.socket.close(None))
            .await
            .map_err(|_| TransportError::Timeout)?
            .map_err(|_| TransportError::Disconnected)
    }
    pub async fn connect(url: &str, timeout: Duration) -> Result<Self, TransportError> {
        let (socket, _) = tokio::time::timeout(timeout, connect_async(url))
            .await
            .map_err(|_| TransportError::Timeout)?
            .map_err(|_| TransportError::Disconnected)?;
        Ok(Self { socket, next_id: 1 })
    }

    pub async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, TransportError> {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        let payload = json!({ "id": id, "method": method, "params": params }).to_string();
        let socket = &mut self.socket;
        tokio::time::timeout(timeout, async move {
            socket
                .send(Message::Text(payload.into()))
                .await
                .map_err(|_| TransportError::Disconnected)?;
            loop {
                let message = socket
                    .next()
                    .await
                    .ok_or(TransportError::Disconnected)?
                    .map_err(|_| TransportError::Disconnected)?;
                let Message::Text(text) = message else {
                    continue;
                };
                let value: Value =
                    serde_json::from_str(&text).map_err(|_| TransportError::InvalidResponse)?;
                if value.get("id").and_then(Value::as_u64) != Some(id) {
                    continue;
                }
                if value.get("error").is_some() {
                    return Err(TransportError::InvalidResponse);
                }
                return Ok(value.get("result").cloned().unwrap_or(Value::Null));
            }
        })
        .await
        .map_err(|_| TransportError::Timeout)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn skips_events_and_matches_request_id() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _ = socket.next().await.unwrap().unwrap();
            socket
                .send(Message::Text(r#"{"method":"Page.event"}"#.into()))
                .await
                .unwrap();
            socket
                .send(Message::Text(r#"{"id":1,"result":{"ok":true}}"#.into()))
                .await
                .unwrap();
        });
        let mut client = CdpTransport::connect(&format!("ws://{address}"), Duration::from_secs(2))
            .await
            .unwrap();
        let result = client
            .request("Test.method", json!({}), Duration::from_secs(2))
            .await
            .unwrap();
        assert_eq!(result["ok"], true);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn close_bounded_completes_on_loopback() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(message) = socket.next().await {
                if matches!(message, Ok(Message::Close(_)) | Err(_)) {
                    break;
                }
            }
            let _ = socket.close(None).await;
        });
        let mut client = CdpTransport::connect(&format!("ws://{address}"), Duration::from_secs(2))
            .await
            .unwrap();
        assert_eq!(client.close_bounded(Duration::from_secs(2)).await, Ok(()));
        server.await.unwrap();
    }
}
