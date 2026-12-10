use crate::{llm::LlmConfig, personal, personal_pdf::PdfUpload};
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Default)]
pub struct ImageUpload {
    chunks: PdfUpload,
}
fn image_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}
fn mime_ok(m: &str) -> bool {
    matches!(m, "image/png" | "image/jpeg")
}
impl ImageUpload {
    fn key(req: &str, sid: &str, id: &str, mime: &str, total: usize) -> String {
        format!("{sid}:{req}:{id}:{mime}:{total}")
    }
    pub fn append(
        &mut self,
        req: &str,
        sid: &str,
        id: &str,
        mime: &str,
        index: usize,
        total: usize,
        chunk: String,
    ) -> bool {
        if !image_id(id) || !mime_ok(mime) || total > 80 || chunk.len() > 7000 || chunk.is_empty() {
            self.chunks = Default::default();
            return false;
        }
        self.chunks
            .append(&Self::key(req, sid, id, mime, total), index, total, chunk)
    }
    pub fn take(
        &mut self,
        req: &str,
        sid: &str,
        inline: Option<Value>,
        reference: Option<Value>,
    ) -> Option<Value> {
        let mut chunks = std::mem::take(&mut self.chunks);
        let (item, direct) = match (inline, reference) {
            (Some(v), None) => (v, true),
            (None, Some(v)) => (v, false),
            _ => return None,
        };
        let id = item["id"].as_str()?;
        let mime = item["mime"].as_str()?;
        if item["kind"] != "image" || !image_id(id) || !mime_ok(mime) {
            return None;
        }
        let data = if direct {
            let s = item["data_base64"].as_str()?;
            if s.is_empty() || s.len() > 7000 {
                return None;
            }
            s.to_owned()
        } else {
            let total = usize::try_from(item["total_chunks"].as_u64()?).ok()?;
            chunks.take(&Self::key(req, sid, id, mime, total))?
        };
        Some(json!({"mime":mime,"data_base64":data}))
    }
}
pub async fn capabilities(client: &reqwest::Client, cfg: &LlmConfig) -> (bool,bool) {
    if !personal::brain_route(cfg) || !personal::is_room(&cfg.room) {
        return (false,false);
    }
    let request = client
        .get(format!("{}/vision", cfg.base_url.trim_end_matches('/')))
        .bearer_auth(&cfg.api_key)
        .header("x-personal-session", &cfg.room)
        .timeout(Duration::from_millis(900));
    let Ok(response) = request.send().await else {
        return (false,false);
    };
    if !response.status().is_success() {
        return (false,false);
    }
    response
        .json::<Value>()
        .await
        .ok()
        .map_or((false,false),|r| (r["enabled"] == true,r["device_location"] == true))
}
pub async fn inspect(
    client: &reqwest::Client,
    cfg: &LlmConfig,
    image: Value,
    text: &str,
) -> String {
    let failed = "这次没有收到视觉工具回执，可以继续用文字提问。";
    if !personal::brain_route(cfg) || !personal::is_room(&cfg.room) {
        return failed.into();
    }
    let request = client
        .post(format!("{}/vision", cfg.base_url.trim_end_matches('/')))
        .bearer_auth(&cfg.api_key)
        .header("x-personal-session", &cfg.room)
        .timeout(Duration::from_secs(27))
        .json(&json!({"image":image,"question":text}));
    let Ok(resp) = request.send().await else {
        return failed.into();
    };
    if !resp.status().is_success() {
        return failed.into();
    }
    resp.json::<Value>()
        .await
        .ok()
        .and_then(|v| {
            v["text"]
                .as_str()
                .filter(|t| !t.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| failed.into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chunks_are_single_use_and_bound_to_sid_request_and_image() {
        let mut u = ImageUpload::default();
        let id = "a".repeat(32);
        let reference = || json!({"kind":"image","id":id,"mime":"image/png","total_chunks":2});
        for (sid, req, expect) in [
            ("sid1", "r1", true),
            ("sid2", "r1", false),
            ("sid1", "r2", false),
        ] {
            assert!(u.append("r1", "sid1", &id, "image/png", 0, 2, "AA".into()));
            assert!(u.append("r1", "sid1", &id, "image/png", 1, 2, "BB".into()));
            let got = u.take(req, sid, None, Some(reference()));
            assert_eq!(got.is_some(), expect);
            if expect {
                assert_eq!(got.unwrap()["data_base64"], "AABB");
            }
            assert!(u.take("r1", "sid1", None, Some(reference())).is_none());
        }
        assert!(!u.append("r1", "sid1", &id, "image/png", 0, 81, "a".into()));
        assert!(!u.append("r1", "sid1", &id, "image/png", 0, 2, "a".repeat(7001)));
    }
}
