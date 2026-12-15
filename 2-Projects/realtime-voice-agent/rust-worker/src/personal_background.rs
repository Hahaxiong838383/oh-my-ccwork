//! Explicit private background lookups. The RTC loop alone decides when there is a speech gap.
use crate::{llm::LlmConfig, personal};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Clone)]
struct Endpoint {
    client: Client,
    url: String,
    key: String,
    room: String,
    worker: String,
}

impl Endpoint {
    async fn post(&self, mut body: Value) -> Option<Value> {
        body["worker"] = json!(self.worker);
        personal::with_owner_header(
            self.client
                .post(&self.url)
                .bearer_auth(&self.key)
                .header("x-personal-session", &self.room),
            &self.room,
        )
            .json(&body)
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?
            .json()
            .await
            .ok()
    }
    fn send(&self, body: Value) {
        let endpoint = self.clone();
        tokio::spawn(async move {
            endpoint.post(body).await;
        });
    }
}

#[derive(Deserialize)]
struct Offer {
    id: String,
    token: String,
    text: String,
    sources: Value,
}

pub struct Session {
    endpoint: Endpoint,
    pending: Option<oneshot::Receiver<Option<Offer>>>,
    active: Option<(String, String)>,
    quiet_since: Option<Instant>,
    next: Instant,
}

impl Session {
    pub fn from_config(cfg: &LlmConfig) -> Option<Self> {
        if !personal::voice_brain(cfg) {
            return None;
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(2))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        Some(Self {
            endpoint: Endpoint {
                client,
                url: format!("{}/background", cfg.base_url.trim_end_matches('/')),
                key: cfg.api_key.clone(),
                room: cfg.room.clone(),
                worker: Uuid::new_v4().to_string(),
            },
            pending: None,
            active: None,
            quiet_since: None,
            next: Instant::now(),
        })
    }
    pub fn poll(&mut self, safe: bool) -> Option<(String, personal::Metadata)> {
        let now = Instant::now();
        if !safe {
            self.quiet_since = None;
        }
        let quiet = safe
            && now.duration_since(*self.quiet_since.get_or_insert(now))
                >= Duration::from_millis(500);
        if let Some(rx) = self.pending.as_mut() {
            let offer = match rx.try_recv() {
                Ok(v) => v,
                Err(oneshot::error::TryRecvError::Empty) => return None,
                Err(oneshot::error::TryRecvError::Closed) => None,
            };
            self.pending = None;
            if let Some(offer) = offer {
                self.active = Some((offer.id, offer.token));
                if !quiet {
                    self.finish("deferred");
                    return None;
                }
                let meta = personal::Metadata::from_final(
                    &json!({"tool":"search","sources":offer.sources}),
                )?;
                return Some((offer.text, meta));
            }
        }
        if quiet && self.pending.is_none() && self.active.is_none() && now >= self.next {
            self.next = now + Duration::from_secs(2);
            let (tx, rx) = oneshot::channel();
            self.pending = Some(rx);
            let endpoint = self.endpoint.clone();
            tokio::spawn(async move {
                let value = endpoint.post(json!({"op":"take"})).await;
                let offer =
                    value.and_then(|v| serde_json::from_value::<Offer>(v["delivery"].clone()).ok());
                let _ = tx.send(offer);
            });
        }
        None
    }
    pub fn finish(&mut self, outcome: &str) {
        if let Some((id, token)) = self.active.take() {
            self.endpoint
                .send(json!({"op":"receipt","id":id,"token":token,"outcome":outcome}));
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.endpoint.send(json!({"op":"disconnect"}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // Drive the same poll/HTTP/receipt path as the RTC tick, including a fresh
    // speech onset between issuing the HTTP request and receiving the result.
    #[tokio::test]
    async fn input_during_claim_defers_and_quiet_reclaims_once() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/background", listener.local_addr().unwrap());
        let (observed, mut events) = tokio::sync::mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            let mut takes = 0;
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = Vec::new();
                let body = loop {
                    if socket.read_buf(&mut buf).await.unwrap() == 0 {
                        panic!("incomplete test request");
                    }
                    if let Some(end) = buf.windows(4).position(|v| v == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&buf[..end]).to_lowercase();
                        assert!(headers.contains("x-personal-session: pv-test"));
                        assert!(headers.contains("authorization: bearer fixture"));
                        let length: usize = headers
                            .lines()
                            .find_map(|v| v.strip_prefix("content-length: "))
                            .unwrap()
                            .parse()
                            .unwrap();
                        if buf.len() >= end + 4 + length {
                            break serde_json::from_slice::<Value>(&buf[end + 4..end + 4 + length])
                                .unwrap();
                        }
                    }
                };
                let op = body["op"].as_str().unwrap();
                let reply = if op == "take" {
                    takes += 1;
                    json!({"delivery":{"id":"2268","token":takes.to_string(),"text":"带来源的结果。",
                        "sources":[{"title":"原文","url":"https://example.org/paper","date":null}]}})
                } else {
                    json!({"ok":true})
                };
                let payload = reply.to_string();
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            payload.len(),
                            payload
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
                let _ = observed.send(body);
            }
        });
        let mut s = Session {
            endpoint: Endpoint {
                client: Client::new(),
                url,
                room: "pv-test".into(),
                key: "fixture".into(),
                worker: Uuid::new_v4().to_string(),
            },
            pending: None,
            active: None,
            quiet_since: None,
            next: Instant::now(),
        };
        assert!(s.poll(false).is_none());
        assert!(s.pending.is_none());
        let quiet = Instant::now() - Duration::from_secs(1);
        s.quiet_since = Some(quiet);
        assert!(s.poll(true).is_none());
        assert_eq!(events.recv().await.unwrap()["op"], "take");
        tokio::time::timeout(Duration::from_secs(2), async {
            while s.pending.is_some() {
                assert!(s.poll(false).is_none());
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let returned = events.recv().await.unwrap();
        assert_eq!(returned["outcome"], "deferred");
        assert_eq!(returned["token"], "1");
        s.quiet_since = Some(quiet);
        s.next = quiet;
        assert!(s.poll(true).is_none());
        let (text, meta) = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(v) = s.poll(true) {
                    break v;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(text, "带来源的结果。");
        assert_eq!(
            serde_json::to_value(meta).unwrap()["sources"][0]["title"],
            "原文"
        );
        assert_eq!(events.recv().await.unwrap()["op"], "take");
        assert!(s.poll(true).is_none());
        s.finish("completed");
        s.finish("interrupted");
        let receipt = events.recv().await.unwrap();
        assert_eq!(receipt["outcome"], "completed");
        assert_eq!(receipt["token"], "2");
        drop(s);
        assert_eq!(events.recv().await.unwrap()["op"], "disconnect");
        server.abort();
    }
}
