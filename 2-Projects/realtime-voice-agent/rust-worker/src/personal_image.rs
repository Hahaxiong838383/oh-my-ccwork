use crate::{llm::LlmConfig, personal, personal_pdf::PdfUpload};
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};

#[derive(Default)]
pub struct ImageUpload {
    chunks: PdfUpload,
    chunk_owner: Option<(String, String)>,
    cancelled: HashSet<(String, String)>,
}
#[derive(serde::Serialize)]
pub struct Image {
    id: String,
    mime: String,
    data_base64: String,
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
    fn cancelled(&self, req: &str, sid: &str) -> bool {
        self.cancelled.len() >= personal::MAX_TURNS || self.cancelled.contains(&(sid.to_owned(), req.to_owned()))
    }
    pub fn cancel(&mut self, req: &str, sid: &str, unseen: bool) {
        if self.chunk_owner.as_ref().is_some_and(|(s,r)| s==sid && r==req) {
            self.chunks = Default::default();
            self.chunk_owner = None;
        }
        // A reliable cancel may arrive before the sender finishes publishing the image.
        if unseen && self.cancelled.len() < personal::MAX_TURNS {
            self.cancelled.insert((sid.to_owned(),req.to_owned()));
        }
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
        if self.cancelled(req, sid) { return false; }
        if !image_id(id) || !mime_ok(mime) || total > 80 || chunk.len() > 7000 || chunk.is_empty() {
            self.chunks = Default::default();
            return false;
        }
        let accepted = self.chunks.append(&Self::key(req, sid, id, mime, total), index, total, chunk);
        self.chunk_owner = accepted.then(|| (sid.to_owned(), req.to_owned()));
        accepted
    }
    pub fn take(
        &mut self,
        req: &str,
        sid: &str,
        inline: Option<Value>,
        reference: Option<Value>,
    ) -> Option<Image> {
        if self.cancelled(req, sid) { return None; }
        self.chunk_owner = None;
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
        Some(Image{id:id.to_owned(), mime:mime.to_owned(), data_base64:data})
    }
}
pub async fn capabilities(client: &reqwest::Client, cfg: &LlmConfig) -> (bool,bool) {
    if !personal::brain_route(cfg) || !personal::is_room(&cfg.room) {
        return (false,false);
    }
    let request = personal::with_owner_header(
        client
            .get(format!("{}/vision", cfg.base_url.trim_end_matches('/')))
            .bearer_auth(&cfg.api_key)
            .header("x-personal-session", &cfg.room),
        &cfg.room,
    )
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
    image: Image,
    text: &str,
    request_id: &str,
    approval: Option<&Value>,
) -> String {
    let failed = "这次没有收到视觉工具回执，可以继续用文字提问。";
    if !personal::brain_route(cfg) || !personal::is_room(&cfg.room) {
        return failed.into();
    }
    let body = image_request(image, text, request_id, approval);
    let request = personal::with_owner_header(
        client
            .post(format!("{}/vision", cfg.base_url.trim_end_matches('/')))
            .bearer_auth(&cfg.api_key)
            .header("x-personal-session", &cfg.room)
            .header("x-personal-request-id", request_id),
        &cfg.room,
    )
        .timeout(Duration::from_secs(27))
        .json(&body);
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
fn image_request(image: Image, text: &str, request_id: &str, approval: Option<&Value>) -> Value {
    let expected = json!({"request_id":request_id,"image_id":image.id});
    let mut body = json!({"requestId":request_id,"image":image,"question":text});
    if approval == Some(&expected) {
        body["imageApproval"] = json!({"requestId":request_id,"imageId":image.id});
    }
    body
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
                assert_eq!(got.unwrap().data_base64, "AABB");
            }
            assert!(u.take("r1", "sid1", None, Some(reference())).is_none());
        }
        assert!(!u.append("r1", "sid1", &id, "image/png", 0, 81, "a".into()));
        assert!(!u.append("r1", "sid1", &id, "image/png", 0, 2, "a".repeat(7001)));
    }
    #[test]
    fn approval_binds_both_actual_ids_and_is_never_inherited() {
        let id = "AB".repeat(16);
        let req = "12".repeat(16);
        let inline = || json!({"kind":"image","id":id,"mime":"image/png","data_base64":"QUJD"});
        let valid = json!({"request_id":req,"image_id":id});
        for (proof, allowed) in [
            (Some(valid.clone()), true),
            (None, false),
            (Some(json!({"request_id":"01".repeat(16),"image_id":id})), false),
            (Some(json!({"request_id":req,"image_id":id.to_lowercase()})), false),
            (Some(json!({"request_id":req})), false),
            (Some(json!({"request_id":req,"image_id":id,"approved":false})), false),
        ] {
            let image = ImageUpload::default().take(&req,"sid",Some(inline()),None).unwrap();
            let body = image_request(image,"文字",&req,proof.as_ref());
            assert_eq!(body["requestId"],req);
            assert_eq!(body["image"],json!({"id":id,"mime":"image/png","data_base64":"QUJD"}));
            assert_eq!(body.get("imageApproval").is_some(),allowed);
            if allowed { assert_eq!(body["imageApproval"],json!({"requestId":req,"imageId":id})); }
        }
    }

    #[test]
    fn cancellation_only_revokes_the_matching_request_and_sid() {
        let mut upload = ImageUpload::default();
        let id = "ab".repeat(16);
        let reference = || json!({"kind":"image","id":id,"mime":"image/png","total_chunks":2});
        let inline = || json!({"kind":"image","id":id,"mime":"image/png","data_base64":"QUJD"});
        assert!(upload.append("first","sender",&id,"image/png",0,2,"AA".into()));
        upload.cancel("other","sender",true);
        upload.cancel("first","different-sid",true);
        assert!(upload.append("first","sender",&id,"image/png",1,2,"BB".into()));
        assert!(upload.take("first","sender",None,Some(reference())).is_some());
        assert!(upload.append("third","sender",&id,"image/png",0,2,"AA".into()));
        upload.cancel("third","sender",true);
        assert!(!upload.append("third","sender",&id,"image/png",1,2,"BB".into()));
        assert!(upload.take("third","sender",Some(inline()),None).is_none());
        assert!(upload.take("other","sender",Some(inline()),None).is_none());
        assert!(upload.take("other","different-sid",Some(inline()),None).is_some());
    }

    #[test]
    fn a_reference_cannot_relabel_uploaded_bytes_to_another_image() {
        let mut upload = ImageUpload::default();
        let id = "ab".repeat(16);
        let other = "cd".repeat(16);
        assert!(upload.append("req", "sid", &id, "image/png", 0, 1, "QUJD".into()));
        let switched = json!({"kind":"image","id":other,"mime":"image/png","total_chunks":1});
        assert!(upload.take("req", "sid", None, Some(switched)).is_none());
    }

}
