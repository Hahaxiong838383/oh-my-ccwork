//! Selected PDF text only. All fragments must come from the current device SID on its private room.
use serde_json::{Value, json};
use std::time::{Duration, Instant};

#[derive(Default)]
pub(crate) struct PdfUpload {
    current: Option<(String, usize, usize, String, Instant)>,
}
impl PdfUpload {
    pub(crate) fn append(&mut self, id:&str, index:usize, total:usize, chunk:String) -> bool {
        if total == 0 || total>180 || chunk.is_empty() || chunk.len()>8500 {
            self.current=None;
            return false;
        }
        if index==0 {
            self.current=Some((id.to_string(),total,0,String::new(),Instant::now()));
        }
        let Some((active,count,next,text,start))=self.current.as_mut() else{return false};
        if active!=id || *count!=total || *next!=index || index>=total ||
            text.len()+chunk.len()>1_500_000 || start.elapsed()>Duration::from_secs(60) {
            self.current=None;
            return false;
        }
        text.push_str(&chunk);
        *next+=1;
        true
    }
    pub(crate) fn take(&mut self,id:&str)->Option<String>{
        let (active,total,next,text,start)=self.current.take()?;
        (active==id && total==next && start.elapsed()<Duration::from_secs(60)).then_some(text)
    }
}

pub(crate) async fn select(client:&reqwest::Client,cfg:&crate::llm::LlmConfig,data:Option<String>,expected:Option<&str>)->Option<Value>{
    if !crate::personal::brain_route(cfg) || !crate::personal::is_room(&cfg.room){return None;}
    let url=format!("{}/document",cfg.base_url.trim_end_matches('/'));
    let request=match data {
        Some(body)=>client.put(url).header("content-type","application/json").body(body),
        None=>client.delete(url),
    };
    let mut request=crate::personal::with_owner_header(
        request.bearer_auth(&cfg.api_key).header("x-personal-session",&cfg.room),
        &cfg.room,
    ).timeout(Duration::from_secs(4));
    if let Some(version)=expected {request=request.header("if-match",version);}
    let response=request.send().await.ok()?.error_for_status().ok()?;
    response.json().await.ok()
}
pub(crate) fn citation(value:&Value)->Option<Value>{
    if value["cleared"].as_bool()==Some(true){return Some(json!({"cleared":true}));}
    let version=value["version"].as_str()?;
    let page=value["page"].as_u64()?;
    let quote=value["quote"].as_str()?;
    if version.len()!=64 || !version.bytes().all(|c|c.is_ascii_hexdigit()) || !(1..=150).contains(&page) || quote.is_empty() || quote.chars().count()>600 {return None;}
    Some(json!({"version":version,"page":page,"quote":quote}))
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test] fn partial_out_of_order_replaced_or_expired_documents_are_never_committed(){
        let mut buf=PdfUpload::default();
        assert!(buf.append("a",0,2,"第一页".into()));
        assert!(buf.take("a").is_none());
        assert!(!buf.append("a",1,2,"tail".into()));
        assert!(buf.append("a",0,2,"old".into()));
        assert!(buf.append("b",0,1,"new".into()));
        assert_eq!(buf.take("b").as_deref(),Some("new"));
        assert!(buf.append("a",0,2,"one".into()));
        buf.current.as_mut().unwrap().4=Instant::now()-Duration::from_secs(61);
        assert!(!buf.append("a",1,2,"two".into()));
    }
}
