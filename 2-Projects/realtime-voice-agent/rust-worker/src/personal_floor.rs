//! Admission for an explicitly transferable private voice room.
use crate::{config::Config, personal};
use anyhow::{Context, Result, ensure};
use hmac::{Hmac, Mac};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use sha2::Sha256;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;
use uuid::Uuid;

pub fn required() -> bool {
    std::env::var("PERSONAL_HANDOFF_ENABLED").as_deref() == Ok("1")
}

fn control_url(raw: &str) -> Result<Url> {
    let mut url = Url::parse(raw)?;
    ensure!(
        url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
            && url.username().is_empty()
            && url.password().is_none(),
        "invalid private edge origin"
    );
    let scheme = match url.scheme() {
        "wss" => "https",
        "ws" if matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) => "http",
        _ => anyhow::bail!("invalid private edge transport"),
    };
    url.set_scheme(scheme)
        .map_err(|_| anyhow::anyhow!("invalid private edge origin"))?;
    url.set_path("/api/voice/worker-session");
    Ok(url)
}

fn signature(key: &[u8], timestamp: &str, body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC key");
    mac.update(timestamp.as_bytes());
    mac.update(b"\n");
    mac.update(body);
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub struct Floor {
    client: Client,
    edge: Url,
    scope: Vec<u8>,
    room: String,
    generation: u64,
    sid: String,
    owner: String,
    device: String,
    instance: String,
    brain: String,
    brain_key: String,
}

impl Floor {
    pub fn from_dispatch(
        config: &Config,
        room: &str,
        sid: &str,
        metadata: &str,
    ) -> Result<Option<Self>> {
        if config.agent_name != personal::AGENT {
            return Ok(None);
        }
        let identity = personal::assigned_device(&config.agent_name, room, metadata)
            .context("invalid private dispatch")?;
        let meta: Value = serde_json::from_str(metadata)?;
        let Some(raw) = meta.get("generation") else {
            ensure!(!required(), "private dispatch requires a room generation");
            return Ok(None);
        };
        let generation = raw
            .as_u64()
            .filter(|v| *v > 0 && *v < 1 << 53)
            .context("invalid private generation")?;
        let (owner, device) = identity
            .strip_prefix("personal:")
            .and_then(|s| s.split_once(':'))
            .context("invalid private identity")?;
        let brain = personal::brain_config(room)?;
        let mut scope =
            Hmac::<Sha256>::new_from_slice(config.api_secret.as_bytes()).expect("HMAC key");
        scope.update(b"personal-voice/worker-session/v1");
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(3))
            .build()?;
        Ok(Some(Self {
            client,
            edge: control_url(&config.ws_url)?,
            scope: scope.finalize().into_bytes().to_vec(),
            room: room.into(),
            sid: sid.into(),
            generation,
            owner: owner.into(),
            device: device.into(),
            instance: Uuid::new_v4().simple().to_string(),
            brain: format!("{}/handoff", brain.base_url.trim_end_matches('/')),
            brain_key: brain.api_key,
        }))
    }

    async fn edge(&self, op: &str) -> Result<Value> {
        let body = serde_json::to_vec(&json!({"op":op,"owner":self.owner,"device":self.device,
            "room":self.room,"generation":self.generation,"room_sid":self.sid,"instance":self.instance}))?;
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)?
            .as_secs()
            .to_string();
        let response = self
            .client
            .post(self.edge.clone())
            .header("X-Personal-Time", &stamp)
            .header(
                "X-Personal-Signature",
                signature(&self.scope, &stamp, &body),
            )
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await?;
        ensure!(
            response.status() == 200,
            "private edge declined Worker session"
        );
        Ok(response.json().await?)
    }
    async fn brain(
        &self,
        room: &str,
        op: &str,
        previous: Option<&str>,
        recover: bool,
    ) -> Result<Value> {
        let response = self
            .client
            .post(&self.brain)
            .bearer_auth(&self.brain_key)
            .header("x-personal-session", room)
            .header("x-personal-owner", &self.owner)
            .json(&json!({"op":op,"previous":previous,"recover":recover}))
            .send()
            .await?;
        ensure!(
            matches!(response.status().as_u16(), 200 | 202),
            "private brain declined room handoff"
        );
        Ok(response.json().await?)
    }

    pub async fn begin(&self) -> Result<()> {
        let grant = self.edge("begin").await?;
        ensure!(
            grant["state"] == "active",
            "private room did not receive ownership"
        );
        let previous = match grant.get("previous_room") {
            None => None,
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|s| personal::is_room(s) && *s != self.room)
                    .context("invalid previous room")?,
            ),
        };
        if let Some(old) = previous {
            self.retire_room(old, true).await?;
        }
        ensure!(
            self.brain(&self.room, "open", previous, false).await?["state"] == "open",
            "private brain did not open the room"
        );
        ensure!(
            self.edge("poll").await?["state"] == "active",
            "private grant changed before connecting"
        );
        Ok(())
    }
    pub async fn watch(&self) {
        loop {
            tokio::time::sleep(Duration::from_millis(700)).await;
            if !self
                .edge("poll")
                .await
                .is_ok_and(|rev| rev["state"] == "active")
            {
                return;
            }
        }
    }
    pub async fn retire(&self) -> Result<()> {
        self.retire_room(&self.room, false).await
    }
    async fn retire_room(&self, room: &str, recover: bool) -> Result<()> {
        for _ in 0..90 {
            match self.brain(room, "retire", None, recover).await {
                Ok(reply) if reply["state"] == "retired" => return Ok(()),
                Ok(reply) if reply["state"] != "draining" => {
                    anyhow::bail!("unexpected private drain state")
                }
                _ => tokio::time::sleep(Duration::from_millis(350)).await,
            }
        }
        anyhow::bail!("private brain drain unconfirmed")
    }
    pub async fn release(&self) -> Result<()> {
        ensure!(
            self.edge("release").await?["state"] == "released",
            "private release unconfirmed"
        );
        Ok(())
    }
}

pub async fn stopped(rx: &mut Option<watch::Receiver<bool>>) {
    if let Some(rx) = rx {
        if !*rx.borrow() {
            let _ = rx.changed().await;
        }
    } else {
        std::future::pending::<()>().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_the_wire_bytes_with_the_worker_key_scope() {
        let mut key = Hmac::<Sha256>::new_from_slice(b"synthetic-worker-secret").unwrap();
        key.update(b"personal-voice/worker-session/v1");
        let key = key.finalize().into_bytes();
        assert_eq!(
            signature(&key, "1800000000", b"{}"),
            "d377fa8a70fed58cc29a79ba64a3ad3e48d6f4239aae167ddcdb8a2e14b64897"
        );
        assert_ne!(
            signature(&key, "1800000000", b"{ }"),
            signature(&key, "1800000000", b"{}")
        );
    }

    #[test]
    fn private_origin_does_not_follow_room_or_participant_input() {
        assert_eq!(
            control_url("wss://example.org:9443").unwrap().as_str(),
            "https://example.org:9443/api/voice/worker-session"
        );
        assert!(control_url("ws://127.0.0.1:7880").is_ok());
        for raw in [
            "ws://example.org",
            "https://example.org",
            "wss://example.org/path",
            "wss://u@example.org",
            "wss://example.org/?p=x",
        ] {
            assert!(control_url(raw).is_err());
        }
    }
}
