//! Personal-room data plane. Sender identity and SID come from LiveKit, never JSON.
use crate::{
    config::Config,
    llm::{self, LlmConfig},
    owned_task::OwnedTask,
};
use anyhow::{Result, ensure};
use livekit::{participant::ParticipantKind, prelude::*};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, OnceLock, RwLock},
    time::Duration,
};
use tokio::{
    sync::mpsc,
    time::{Instant, timeout},
};

pub const AGENT: &str = "personal-xiaoke";
pub const RELAY: &str = "personal-text-relay";
pub const INPUT: &str = "personal.v1.input";
pub const OUTPUT: &str = "personal.v1.output";

/// Phone interaction policy. Each phrase stops a reply while retaining the microphone.
pub fn stop_words() -> HashSet<String> {
    crate::textproc::parse_hotwords_with(None,
        "退出,退出吧,退出对话,结束对话,结束聊天,不聊了,不想聊了,我不想聊了,停,停下,停一下,先停一下,等一下,先等一下,稍等,稍等一下,等会,等会儿,等会等会,等会儿等会儿,先等会,先等会儿,别说了,先别说了,算了别说了,别说话,闭嘴,小可退出,小可停一下")
}

/// Barge-in AEC onset can clip weak leading negations ("不/别") off "不聊了/别说了".
/// Only applied while interrupting active agent playback so normal conversation is untouched.
pub fn is_barge_clipped_stop(text: &str) -> bool {
    matches!(
        crate::textproc::normalize_utterance(text).as_str(),
        "聊了" | "说了"
    )
}

const MAX_TEXT: usize = 4096;
pub(super) const MAX_TURNS: usize = 256;
const MAX_PACKET: usize = 14_000;

fn slug(id: &str) -> bool {
    (1..=32).contains(&id.len())
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn hex_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn personal_room(room: &str) -> bool {
    room.strip_prefix("pv-").is_some_and(hex_id)
}

pub(crate) fn is_room(room: &str) -> bool {
    personal_room(room)
}

pub fn audio_configured() -> bool {
    // 档案已挂上时，房间快照会在 prebuild 里失败可见；不要在这里静默关掉语音。
    if crate::personal_providers::engaged() {
        return true;
    }
    if crate::stt_volc::personal_local_speech::endpoint().is_some() { return true; }
    let has = |key| std::env::var(key).is_ok_and(|value| !value.trim().is_empty());
    let volc = has("VOLC_APP_ID") && has("VOLC_ACCESS_TOKEN");
    let asr = volc || has("VOLC_ASR_API_KEY");
    let tts = match std::env::var("TTS_PROVIDER").as_deref() {
        Ok("xfyun") => crate::tts::TtsCfg::from_env().is_ok(),
        Ok("volc") | Err(_) => volc,
        _ => false,
    };
    asr && tts
}

pub fn primary_owner_id() -> String {
    std::env::var("PERSONAL_OWNER_ID").unwrap_or_else(|_| "owner".to_owned())
}

pub fn is_primary_owner(owner: &str) -> bool {
    slug(owner) && owner == primary_owner_id()
}

pub fn multi_tenant_enabled() -> bool {
    if std::env::var("PERSONAL_MULTI_TENANT").ok().as_deref() == Some("1") {
        return true;
    }
    let primary = primary_owner_id();
    std::env::var("PERSONAL_OWNER_ALLOWLIST")
        .ok()
        .is_some_and(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .any(|item| item == "*" || item != primary)
        })
}

fn matches_owner_with_env(owner: &str, primary: &str, allowlist: Option<&str>) -> bool {
    if !slug(owner) {
        return false;
    }
    if slug(primary) && owner == primary {
        return true;
    }
    let Some(raw) = allowlist else {
        return false;
    };
    for entry in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if entry == "*" || (slug(entry) && entry == owner) {
            return true;
        }
    }
    false
}

fn matches_owner(owner: &str) -> bool {
    let primary = primary_owner_id();
    let allowlist = std::env::var("PERSONAL_OWNER_ALLOWLIST").ok();
    matches_owner_with_env(owner, &primary, allowlist.as_deref())
}

struct RoomOwnerMap {
    by_room: HashMap<String, String>,
    order: VecDeque<String>,
}

fn room_owner_store() -> &'static RwLock<RoomOwnerMap> {
    static STORE: OnceLock<RwLock<RoomOwnerMap>> = OnceLock::new();
    STORE.get_or_init(|| {
        RwLock::new(RoomOwnerMap {
            by_room: HashMap::new(),
            order: VecDeque::new(),
        })
    })
}

pub fn register_room_owner(room: &str, owner: &str) -> bool {
    if !personal_room(room) || !slug(owner) {
        return false;
    }
    let Ok(mut guard) = room_owner_store().write() else {
        return false;
    };
    if let Some(existing) = guard.by_room.get(room) {
        return existing == owner;
    }
    if guard.by_room.len() >= 128
        && let Some(evicted) = guard.order.pop_front()
    {
        guard.by_room.remove(&evicted);
    }
    guard.by_room.insert(room.to_owned(), owner.to_owned());
    guard.order.push_back(room.to_owned());
    true
}

pub fn room_owner(room: &str) -> Option<String> {
    if !personal_room(room) {
        return None;
    }
    room_owner_store()
        .read()
        .ok()
        .and_then(|g| g.by_room.get(room).cloned())
}

pub fn with_owner_header(req: reqwest::RequestBuilder, room: &str) -> reqwest::RequestBuilder {
    match room_owner(room) {
        Some(owner) => req.header("x-personal-owner", owner),
        None => req,
    }
}

pub fn is_primary_owner_metadata(metadata: &str) -> bool {
    #[derive(Deserialize)]
    struct MetaOwner {
        owner_id: String,
    }
    if metadata.trim().is_empty() {
        return true;
    }
    serde_json::from_str::<MetaOwner>(metadata)
        .ok()
        .is_some_and(|m| is_primary_owner(&m.owner_id))
}

pub fn assigned_device(agent: &str, room: &str, metadata: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Binding {
        owner_id: String,
        device_id: String,
    }
    if agent != AGENT || !personal_room(room) {
        return None;
    }
    let binding: Binding = serde_json::from_str(metadata).ok()?;
    if !matches_owner(&binding.owner_id) || !slug(&binding.device_id) {
        return None;
    }
    if !register_room_owner(room, &binding.owner_id) {
        return None;
    }
    Some(format!("personal:{}:{}", binding.owner_id, binding.device_id))
}

fn device_identity(identity: &str) -> bool {
    identity
        .strip_prefix("personal:")
        .and_then(|id| id.split_once(':'))
        .is_some_and(|(owner, device)| matches_owner(owner) && slug(device))
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct VoiceDelivery {
    pub speech_rate:String,
    pub motion:String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bilingual:Option<Bilingual>,
}
#[derive(Clone,Debug,Serialize,Deserialize,PartialEq,Eq)]
pub struct Bilingual {source:String,translated:String}
impl VoiceDelivery {
    pub fn parse(v:&Value)->Option<Self>{
        let d:Self=serde_json::from_value(v.clone()).ok()?;
        if !matches!(d.speech_rate.as_str(),"slow"|"normal"|"fast") || !matches!(d.motion.as_str(),"subtle"|"normal"|"expressive"){return None;}
        if d.bilingual.as_ref().is_some_and(|b|[&b.source,&b.translated].iter().any(|s|s.is_empty()||s.chars().count()>700)){return None;}
        Some(d)
    }
}
pub type DeliverySlot=Arc<std::sync::Mutex<Option<VoiceDelivery>>>;

#[derive(Serialize, Debug)]
pub struct Metadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    document: Option<Value>,
    tool: Option<String>,
    sources: Vec<Source>,
}

#[derive(Serialize, Debug)]
struct Source {
    title: String,
    url: String,
    date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    event_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sampled_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quote: Option<String>,
}

impl Metadata {
    pub fn from_final(value: &Value) -> Option<Self> {
        let tool = value["tool"]
            .as_str()
            .filter(|tool| matches!(*tool, "search" | "weather" | "clock" | "search_cancel"));
        let mut urls = HashSet::new();
        let mut sources: Vec<_> = value["sources"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let url = item["url"].as_str()?;
                if url.len() > 1024 {
                    return None;
                }
                let parsed = reqwest::Url::parse(url).ok()?;
                if parsed.scheme() != "https"
                    || !parsed.username().is_empty()
                    || parsed.password().is_some()
                    || !urls.insert(url)
                {
                    return None;
                }
                let title: String = item["title"]
                    .as_str()
                    .unwrap_or(url)
                    .chars()
                    .take(120)
                    .collect();
                let date = item["date"]
                    .as_str()
                    .filter(|s| s.len() <= 40)
                    .map(str::to_owned);
                let stamp = |field:&str| item[field].as_str().filter(|s|s.len()<=40 && s.bytes().all(|b| b.is_ascii_digit() || b"-:+.TZ".contains(&b))).map(str::to_owned);
                Some(Source {
                    published_at:stamp("published_at"),
                    event_date:stamp("event_date"),
                    sampled_at:stamp("sampled_at"),
                    quote:item["quote"].as_str().map(|s|s.chars().take(180).collect()),
                    title,
                    url: url.to_owned(),
                    date,
                })
            })
            .take(5)
            .collect();
        while serde_json::to_vec(&sources).is_ok_and(|payload| payload.len() > 6500) {
            sources.pop();
        }
        let document=crate::personal_pdf::citation(&value["document"]);
        let saved_note = if value["tool"] == "notes" && value["operation"]["verified"] == true {
            value["operation"]["transaction"]
                .as_str()
                .filter(|id| id.strip_prefix("note-").is_some_and(|suffix| {
                    suffix.len() == 36 && uuid::Uuid::parse_str(suffix).is_ok()
                }))
                .map(str::to_owned)
        } else {
            None
        };
        (tool.is_some() || !sources.is_empty() || document.is_some() || saved_note.is_some()).then(|| Self {
            saved_note,
            document,
            tool: tool.map(str::to_owned),
            sources,
        })
    }
}

pub async fn send(lp: &LocalParticipant, target: &str, frame: Value) -> Result<()> {
    let payload = serde_json::to_vec(&frame)?;
    ensure!(payload.len() <= MAX_PACKET, "personal data frame too big");
    timeout(
        Duration::from_secs(2),
        lp.publish_data(DataPacket {
            payload,
            topic: Some(OUTPUT.into()),
            reliable: true,
            destination_identities: vec![target.into()],
        }),
    )
    .await??;
    Ok(())
}

#[derive(Deserialize)]
struct Request {
    recipient: String,
    id: String,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Action {
    Hello,
    PlaybackPause {turn:Option<u64>,pause_id:Option<String>,last_confirmed_idx:i64,resume_from_idx:usize},
    PlaybackResume {turn:Option<u64>,pause_id:Option<String>},
    SessionConfig { night_whisper: bool },
    DocumentChunk {index:usize,total:usize,chunk:String},
    DocumentCommit,
    DocumentClear,
    ImageChunk {attachment_id:String,mime:String,index:usize,total:usize,chunk:String},
    Text { text: String, store: bool,attachment:Option<Value>,attachment_ref:Option<Value>,image_approval:Option<Value>,map_point:Option<Value> },
    Cancel,
}

// Keep the last ordinary text receipt only for its authenticated participant in this room.
// Audio, attachments and precise location are never retained here.
struct TextReceipt {
    id: String,
    sid: ParticipantSid,
    store: bool,
    text_hash: [u8; 32],
    frame: Option<Value>,
}

impl TextReceipt {
    fn reply_to(&self, id: &str, sid: &ParticipantSid, text: &str, store: bool) -> Option<&Value> {
        if self.id != id || &self.sid != sid || self.store != store {
            return None;
        }
        let hash: [u8; 32] = Sha256::digest(text.as_bytes()).into();
        if self.text_hash == hash { self.frame.as_ref() } else { None }
    }
}

fn valid_map_point(v:&Value)->bool {
    v.as_object().is_some_and(|o|o.len()==3) &&
        v["lat"].as_f64().is_some_and(|n|(-85.0..=85.0).contains(&n)) &&
        v["lon"].as_f64().is_some_and(|n|(-180.0..=180.0).contains(&n)) &&
        matches!(v["category"].as_str(),Some("咖啡店"|"药店"|"餐厅"))
}

pub(crate) fn brain_route(config: &LlmConfig) -> bool {
    config.base_url.trim_end_matches('/') == "http://personal-brain:8080/v1"
        && config.model == "personal-brain"
        && config.url_query.is_empty()
}

/// 个人 Worker 的每一次语言模型请求都只能打到 personal-brain。其他 agent 保持原路由。
pub(crate) fn allow_llm_request(agent: Option<&str>, config: &LlmConfig) -> bool {
    agent != Some(AGENT) || brain_route(config)
}

pub(crate) fn llm_request_allowed(config: &LlmConfig) -> bool {
    allow_llm_request(std::env::var("AGENT_NAME").ok().as_deref(), config)
}

pub fn voice_brain(config: &LlmConfig) -> bool {
    personal_room(&config.room)
        && brain_route(config)
        && std::env::var("AGENT_NAME").is_ok_and(|v| v == AGENT)
}

pub(crate) fn brain_config(room: &str) -> Result<LlmConfig> {
    let mut config =
        LlmConfig::from_env().ok_or_else(|| anyhow::anyhow!("personal brain unavailable"))?;
    ensure!(brain_route(&config), "unexpected personal brain route");
    config.room = room.to_owned();
    config.strip_leading_filler = false;
    config.thinking = "off".into();
    Ok(config)
}

struct TextAnswer {text:String,metadata:Option<Metadata>,keep_history:bool}

async fn answer(
    client: reqwest::Client,
    config: LlmConfig,
    messages: Vec<Value>,
    store: bool,
    request_id: String,
) -> Result<TextAnswer> {
    let (tx, mut rx) = mpsc::channel(32);
    let call = llm::stream_personal_text(&client, &config, messages, tx, store, &request_id);
    let (reply, ()) = tokio::join!(call, async { while rx.recv().await.is_some() {} });
    let outcome=reply?;
    ensure!(outcome.done,"incomplete personal response");
    Ok(TextAnswer{text:outcome.full,metadata:outcome.personal,keep_history:true})
}

#[derive(Clone, Default)]
pub struct NightMode(Arc<std::sync::atomic::AtomicBool>);

impl NightMode {
    pub fn set(&self, enabled: bool) {
        self.0.store(enabled, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn enabled(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::Relaxed)
    }
}

pub fn spoken_night_mode(text: &str) -> Option<bool> {
    let trim = |c: char| c.is_whitespace() || "，,。.!！".contains(c);
    let mut command = text.trim_matches(trim);
    for prefix in ["小可", "请", "你", "这一次", "这次", "这通", "接下来"] {
        if let Some(rest) = command.strip_prefix(prefix) {
            command = rest.trim_matches(trim);
        }
    }
    let command = command.trim_end_matches(['吧', '。', '！', '!']);
    match command {
        "小声说" | "小声点" | "小声一点" | "说小声点" | "轻声说" | "声音小一点"
        | "说话轻一点" | "开启夜间低语" | "打开夜间低语" => Some(true),
        "正常音量" | "恢复正常音量" | "恢复原来的音量" | "恢复正常声音" | "正常声音说"
        | "别小声说了" | "关闭夜间低语" | "退出夜间低语" => Some(false),
        _ => None,
    }
}

pub fn spawn(room: Arc<Room>, device: String, night: NightMode, playback: Option<crate::personal_playback::RoomPlayback>) -> Option<OwnedTask<()>> {
    let config = match brain_config(&room.name()) {
        Ok(config) => config,
        Err(_) => {
            tracing::warn!(room = %room.name(), "personal room text unavailable: check brain route");
            return None;
        }
    };
    let events = room.subscribe();
    Some(OwnedTask::new(tokio::spawn(serve(
        room, events, device, config, night, playback,
    ))))
}

async fn serve(
    room: Arc<Room>,
    mut events: mpsc::UnboundedReceiver<RoomEvent>,
    device: String,
    config: LlmConfig,
    night: NightMode,
    playback: Option<crate::personal_playback::RoomPlayback>,
) {
    let lp = room.local_participant();
    let recipient = lp.identity().to_string();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(llm::REQUEST_TIMEOUT)
        .build()
        .expect("personal brain HTTP client");
    let mut seen = HashSet::new();
    let mut last_receipt: Option<TextReceipt> = None;
    let mut current: Option<(String, ParticipantSid, OwnedTask<Result<TextAnswer>>)> = None;
    let mut history: Vec<Value> = Vec::new();
    let mut history_mode = None;
    let mut user_msg = Value::Null;
    let mut last_hello: Option<Instant> = None;
    let mut upload=crate::personal_pdf::PdfUpload::default();
    let mut images=crate::personal_image::ImageUpload::default();
    let mut vision_enabled=false;
    let mut device_location=false;
    let mut selected_pdf:Option<String>=None;
    loop {
        tokio::select! {
            biased;
            event = events.recv() => match event {
                Some(RoomEvent::DataReceived { payload, topic, kind: DataPacketKind::Reliable, participant: Some(p) })
                    if topic.as_deref() == Some(INPUT) && p.identity().as_str() == device
                    && p.kind() == ParticipantKind::Standard
                    && in_room(&room, &device, &p.sid()) && payload.len() <= MAX_PACKET =>
                {
                    let Ok(request) = serde_json::from_slice::<Request>(&payload) else { continue };
                    if request.recipient != recipient || !hex_id(&request.id) { continue; }
                    let id = request.id;
                    match request.action {
                        Action::PlaybackPause {turn,pause_id,last_confirmed_idx,resume_from_idx} => {
                            if let Some(player) = &playback {
                                let a=player.pause(&p.sid().to_string(),turn,&id,pause_id.as_deref(),last_confirmed_idx,resume_from_idx);
                                let _=send(&lp,&device,json!({"type":"playback_status","id":id,"turn":turn,
                                    "pause_id":a.pause_id,"state":a.state,"resume_from_idx":a.index})).await;
                            }
                        }
                        Action::PlaybackResume {turn,pause_id} => {
                            if let Some(player) = &playback {
                                let sid=p.sid().to_string();
                                let a=player.resume(&sid,turn,&id,pause_id.as_deref());
                                if send(&lp,&device,json!({"type":"playback_status","id":id,"turn":turn,
                                    "pause_id":a.pause_id,"state":a.state,"resume_from_idx":a.index})).await.is_ok()
                                    && a.state=="resumed" && in_room(&room,&device,&p.sid()) {
                                    player.release(&sid, turn, &id, &a.pause_id);
                                }
                            }
                        }
                        Action::SessionConfig { night_whisper } => {
                            if recipient != RELAY {
                                night.set(night_whisper);
                                let _ = send(&lp, &device, json!({
                                    "type":"session_mode","id":id,"night_whisper":night.enabled()
                                })).await;
                            }
                        }
                        Action::Hello => {
                            if last_hello.is_some_and(|t| t.elapsed() < Duration::from_millis(450)) { continue; }
                            last_hello = Some(Instant::now());
                            let voice = lp.identity().as_str() != RELAY && audio_configured();
                            (vision_enabled,device_location)=crate::personal_image::capabilities(&client,&config).await;
                            let mut ready = json!({"type":"ready","id":id,"voice":voice,"vision_enabled":vision_enabled,"device_location":device_location});
                            if recipient != RELAY {
                                ready["night_whisper"] = json!(night.enabled());
                            }
                            let _ = send(&lp, &device, ready).await;
                        }
                        Action::DocumentChunk {index,total,chunk} => {
                            if !upload.append(&id,index,total,chunk) {
                                let _=send(&lp,&device,json!({"type":"document_result","id":id,"ok":false})).await;
                            }
                        }
                        Action::DocumentCommit | Action::DocumentClear => {
                            let clear=matches!(request.action,Action::DocumentClear);
                            let payload=upload.take(&id);
                            let receipt=if clear || payload.is_some() {
                                crate::personal_pdf::select(&client,&config,payload.filter(|_|!clear),None).await
                            }else{None};
                            if let Some(value)=receipt.as_ref(){selected_pdf=value["version"].as_str().map(str::to_owned);}
                            let _=send(&lp,&device,json!({"type":"document_result","id":id,"ok":receipt.is_some(),"document":receipt})).await;
                        }
                        Action::Cancel => {
                            if last_receipt.as_ref().is_some_and(|r| r.id == id && r.sid == p.sid()) {
                                last_receipt = None;
                            }
                            images.cancel(&id,p.sid().as_str(),!seen.contains(&id));
                            if current.as_ref().is_some_and(|(running, sid, _)| running == &id && *sid == p.sid()) {
                                current.take();
                                let _ = send(&lp, &device, json!({"type":"cancelled", "id":id})).await;
                            }
                        }
                        Action::ImageChunk{attachment_id,mime,index,total,chunk}=>{
                            if vision_enabled && !seen.contains(&id){
                                images.append(&id,p.sid().as_str(),&attachment_id,&mime,index,total,chunk);
                            }
                        }
                        Action::Text { text, store,attachment,attachment_ref,image_approval,map_point } => {
                            let text = text.trim();
                            if text.is_empty() || text.len() > MAX_TEXT { continue; }
                            let ordinary = attachment.is_none() && attachment_ref.is_none() && map_point.is_none();
                            if seen.contains(&id) {
                                if ordinary {
                                    let reply = last_receipt.as_ref().and_then(|r| r.reply_to(&id, &p.sid(), text, store));
                                    if let Some(frame) = reply {
                                        let _ = send(&lp, &device, frame.clone()).await;
                                    }
                                }
                                continue;
                            }
                            if seen.len() == MAX_TURNS || current.is_some() {
                                let _ = send(&lp, &device, json!({"type":"busy", "id":id})).await;
                                continue;
                            }
                            seen.insert(id.clone());
                            last_receipt = ordinary.then(|| TextReceipt {
                                id: id.clone(), sid: p.sid(), store, text_hash: Sha256::digest(text.as_bytes()).into(), frame: None,
                            });
                            if history_mode != Some(store) {
                                history.clear();
                                history_mode = Some(store);
                            }
                            user_msg = json!({"role":"user", "content":text});
                            let mut messages = history.clone();
                            messages.push(user_msg.clone());
                            let task = if let Some(point)=map_point {
                                let cfg=config.clone();let http=client.clone();let enabled=device_location;
                                tokio::spawn(async move{
                                    let missing=||TextAnswer{text:"本通未取得一次定位的地图结果，可口述公共地标。".into(),metadata:None,keep_history:false};
                                    if !enabled || !brain_route(&cfg) || !is_room(&cfg.room) || !valid_map_point(&point) {return Ok(missing());}
                                    let response=crate::personal::with_owner_header(
                                        http.post(format!("{}/places",cfg.base_url.trim_end_matches('/')))
                                            .bearer_auth(&cfg.api_key).header("x-personal-session",&cfg.room),
                                        &cfg.room,
                                    ).json(&point)
                                        .timeout(Duration::from_secs(14)).send().await?;
                                    if !response.status().is_success(){return Ok(missing());}
                                    let reply:Value=response.json().await?;
                                    Ok(TextAnswer{text:reply["text"].as_str().unwrap_or("地图未返回结果。").to_owned(),metadata:Metadata::from_final(&reply),keep_history:false})
                                })
                            }else if attachment.is_some() || attachment_ref.is_some(){
                                let image=images.take(&id,p.sid().as_str(),attachment,attachment_ref);
                                let cfg=config.clone();let http=client.clone();let prompt=text.to_string();let request_id=id.clone();
                                tokio::spawn(async move{
                                    let result=match image {
                                        _ if !vision_enabled=>"本通没有启用视觉工具，可以继续用文字提问。".into(),
                                        None=>"没有收到完整截图，请重新选择。".into(),
                                        Some(img)=>crate::personal_image::inspect(&http,&cfg,img,&prompt,&request_id,image_approval.as_ref()).await,
                                    };
                                    Ok(TextAnswer{text:result,metadata:None,keep_history:false})
                                })
                            }else{tokio::spawn(answer(client.clone(), config.clone(), messages, store, id.clone()))};
                            current = Some((id, p.sid(), OwnedTask::new(task)));
                        }
                    }
                }
                Some(RoomEvent::ParticipantDisconnected(p)) => {
                    if p.identity().as_str() == device {
                        if let Some(player)=&playback {player.forget_peer(&p.sid().to_string());}
                        if last_receipt.as_ref().is_some_and(|r| r.sid == p.sid()) { last_receipt = None; }
                        history.clear();
                        upload=Default::default();
                        images=Default::default();
                        if let Some(version)=selected_pdf.take(){
                            let _=crate::personal_pdf::select(&client,&config,None,Some(&version)).await;
                        }
                        if current.as_ref().is_some_and(|(_, sid, _)| *sid == p.sid()) { current.take(); }
                    }
                }
                Some(RoomEvent::Disconnected { .. }) | None => break,
                _ => {}
            },
            result = async { (&mut current.as_mut().unwrap().2).await }, if current.is_some() => {
                let (id, sid, _) = current.take().unwrap();
                if !in_room(&room, &device, &sid) { continue; }
                let frame = match result {
                    Ok(Ok(outcome)) if !outcome.text.trim().is_empty() => {
                        let mut text: String = outcome.text.chars().take(1800).collect();
                        while serde_json::to_vec(&text).is_ok_and(|payload| payload.len() > 7000) {
                            text.pop();
                        }
                        if outcome.keep_history {
                            if history.len() == 8 { history.drain(..2); }
                            history.push(std::mem::take(&mut user_msg));
                            history.push(json!({"role":"assistant","content":text}));
                        }
                        json!({"type":"text_result", "id":id, "text":text, "metadata":outcome.metadata})
                    }
                    _ => json!({"type":"error", "id":id}),
                };
                if let Some(receipt) = last_receipt.as_mut().filter(|r| r.id == id && r.sid == sid) {
                    receipt.frame = Some(frame.clone());
                }
                let _ = send(&lp, &device, frame).await;
            }
        }
    }
    if let Some(version)=selected_pdf {
        let _=crate::personal_pdf::select(&client,&config,None,Some(&version)).await;
    }
}

pub fn in_room(room: &Room, device: &str, sid: &ParticipantSid) -> bool {
    room.remote_participants()
        .get(&ParticipantIdentity::from(device))
        .is_some_and(|p| p.sid() == *sid)
}

// Temporary data-only participant. Uses the existing ListRooms grant on the NAS;
// each RTC ticket is limited to data publication in one personal room.
pub async fn relay(config: Config) -> Result<()> {
    // The admitted primary Worker also serves text. The polling relay has no signed generation or tenant grant.
    if config.agent_name==AGENT && (crate::personal_floor::required() || multi_tenant_enabled()) {
        tracing::info!("private text is served by the admitted room Worker");
        return std::future::pending().await;
    }
    ensure!(
        config.agent_name == AGENT,
        "relay requires the personal agent configuration"
    );
    brain_config("")?;
    let url = reqwest::Url::parse(&config.ws_url)?;
    ensure!(
        url.scheme() == "wss" && url.path() == "/" && url.query().is_none(),
        "relay requires a WSS origin"
    );
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()?;
    let endpoint = format!(
        "{}/twirp/livekit.RoomService/ListRooms",
        config
            .ws_url
            .trim_end_matches('/')
            .replacen("wss:", "https:", 1)
    );
    let mut rooms: HashMap<String, OwnedTask<()>> = HashMap::new();
    let mut interval = tokio::time::interval(Duration::from_secs(2));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    tracing::info!("personal text relay started");
    loop {
        interval.tick().await;
        rooms.retain(|_, task| !task.is_finished());
        let token = crate::token::room_list_jwt(&config.api_key, &config.api_secret)?;
        let listed = async {
            Ok::<Value, reqwest::Error>(
                http.post(&endpoint)
                    .bearer_auth(token)
                    .json(&json!({}))
                    .send()
                    .await?
                    .error_for_status()?
                    .json()
                    .await?,
            )
        }
        .await;
        let Ok(listed) = listed else {
            tracing::warn!("personal text relay could not list rooms");
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        };
        for room in listed["rooms"].as_array().into_iter().flatten() {
            if rooms.len() >= 4 {
                break;
            }
            let (Some(name), Some(sid)) = (room["name"].as_str(), room["sid"].as_str()) else {
                continue;
            };
            let count = room["numParticipants"]
                .as_u64()
                .or_else(|| room["num_participants"].as_u64())
                .unwrap_or(0);
            if !personal_room(name) || count == 0 || rooms.contains_key(name) {
                continue;
            }
            let join =
                crate::token::personal_relay_jwt(&config.api_key, &config.api_secret, name, RELAY)?;
            let url = config.ws_url.clone();
            let sid = sid.to_owned();
            let task = tokio::spawn(async move {
                if let Err(err) = relay_room(&url, &join, &sid).await {
                    tracing::warn!(reason = %err, "personal text relay room ended");
                }
            });
            rooms.insert(name.into(), OwnedTask::new(task));
        }
    }
}

async fn relay_room(url: &str, token: &str, sid: &str) -> Result<()> {
    let mut options = RoomOptions::default();
    options.auto_subscribe = false;
    let (room, _) = timeout(Duration::from_secs(8), Room::connect(url, token, options)).await??;
    let room = Arc::new(room);
    if room.sid().await.as_str() == sid {
        let devices: Vec<_> = room
            .remote_participants()
            .keys()
            .filter(|id| device_identity(id.as_str()))
            .cloned()
            .collect();
        if let [device] = devices.as_slice()
            && let Some(mut text) = spawn(room.clone(), device.to_string(), NightMode::default(), None)
        {
            loop {
                tokio::select! {
                    _ = &mut text => break,
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {
                        if !room.remote_participants().contains_key(device) { break; }
                    }
                }
            }
        }
    }
    let _ = timeout(Duration::from_secs(3), room.close()).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_voice_commands_only_apply_to_this_private_room() {
        for text in ["这次小声说", "小可，请你轻声说。", "小声一点吧"] {
            assert_eq!(spoken_night_mode(text), Some(true));
        }
        for text in ["恢复正常音量", "关闭夜间低语", "别小声说了"] {
            assert_eq!(spoken_night_mode(text), Some(false));
        }
        for text in ["她这次小声说了什么", "小声说是什么意思", "以后都小声说",
                     "不要小声说这个词", "这次说简短点", "把电视声音调小"] {
            assert_eq!(spoken_night_mode(text), None, "{text}");
        }
        let first = NightMode::default();
        let reader = first.clone();
        first.set(true);
        assert!(reader.enabled());
        assert!(!NightMode::default().enabled());
        first.set(false);
        assert!(!reader.enabled());
    }

    #[test]
    fn phone_stops_only_on_an_explicit_request() {
        let words = stop_words();
        for text in ["退出。", "嗯，退出吧", "先停一下", "小可，退出", "等会等会", "等会儿", "等一下"] {
            assert!(crate::textproc::is_stop_only(&words, text), "{text}");
        }
        for text in ["不要退出", "退出是什么意思", "晚安", "我要睡觉了", "先停一下，现在北京时间几点", "等会我去买菜", "等一下北京几点了"] {
            assert!(!crate::textproc::is_stop_only(&words, text), "{text}");
        }
    }

    #[test]
    fn personal_worker_rejects_vendor_llm_endpoint() {
        let brain = LlmConfig {
            base_url: "http://personal-brain:8080/v1".into(),
            api_key: "brain-auth".into(),
            model: "personal-brain".into(),
            instructions: String::new(),
            thinking: "off".into(),
            strip_leading_filler: false,
            url_query: String::new(),
            room: "pv-0123456789abcdef0123456789abcdef".into(),
        };
        assert!(allow_llm_request(Some(AGENT), &brain));
        assert!(brain_route(&brain));
        let mut vendor = brain.clone();
        vendor.base_url = "https://api.deepseek.com".into();
        vendor.model = "deepseek-v4".into();
        assert!(!allow_llm_request(Some(AGENT), &vendor));
        assert!(allow_llm_request(Some("voice-worker-rust"), &vendor));
        vendor.base_url = "http://personal-brain:8080/v1".into();
        vendor.model = "personal-brain".into();
        vendor.url_query = "token=forward".into();
        assert!(!allow_llm_request(Some(AGENT), &vendor));
    }

    #[test]
    fn binding_requires_personal_dispatch_and_signed_ticket_shape() {
        let room = "pv-1234567890abcdef1234567890abcdef";
        let meta = r#"{"owner_id":"owner","device_id":"test-1"}"#;
        assert_eq!(
            assigned_device(AGENT, room, meta).as_deref(),
            Some("personal:owner:test-1")
        );
        assert!(assigned_device("voice-worker-rust", room, meta).is_none());
        assert!(assigned_device(AGENT, room, r#"{"owner_id":"other","device_id":"test-1"}"#).is_none());
        assert!(!device_identity("personal:other:test-1"));
        assert!(assigned_device(AGENT, "pv-other", meta).is_none());
        assert!(
            assigned_device(
                AGENT,
                room,
                r#"{"owner_id":"owner","device_id":"bad:device"}"#
            )
            .is_none()
        );
    }

    #[test]
    fn only_a_verified_note_commit_reaches_the_handset() {
        let id = format!("note-{}", uuid::Uuid::new_v4());
        let value = json!({"tool":"notes","operation":{"verified":true,"transaction":id}});
        assert_eq!(serde_json::to_value(Metadata::from_final(&value).unwrap()).unwrap()["saved_note"], id);
        for invalid in [
            json!({"tool":"notes"}),
            json!({"tool":"clock","operation":{"verified":true,"transaction":id}}),
            json!({"tool":"notes","operation":{"verified":false,"transaction":id}}),
            json!({"tool":"notes","operation":{"verified":true,"transaction":"unknown"}}),
        ] {
            assert!(Metadata::from_final(&invalid).and_then(|meta| meta.saved_note).is_none());
        }
    }

    #[test]
    fn filters_links_and_preserves_valid_sources() {
        let metadata = Metadata::from_final(&json!({"tool":"search", "sources":[
            {"url":"javascript:alert(1)"},
            {"url":"https://name:pass@example.org"},
            {"url":"https://www.python.org/downloads/", "title":"Python", "date":null},
            {"url":"https://www.python.org/downloads/"}
        ]}))
        .unwrap();
        assert_eq!(metadata.tool.as_deref(), Some("search"));
        assert_eq!(metadata.sources.len(), 1);
        assert_eq!(metadata.sources[0].title, "Python");
    }
    #[test]
    fn original_report_fields_survive_the_final_rtc_frame() {
        let meta=Metadata::from_final(&json!({"tool":"search","sources":[
            {"title":"报道","url":"https://example.org/report","published_at":"2026-12-04T16:00:00+08:00","event_date":"2026-11-27","quote":"11月27日收盘。"},
            {"title":"行情","url":"https://example.org/quote","sampled_at":"2026-12-04T15:00:00+08:00"}
        ]})).unwrap();
        let packet=json!({"type":"voice_result","id":"5","metadata":meta});
        let sources=&packet["metadata"]["sources"];
        assert_eq!(sources[0]["event_date"],"2026-11-27");
        assert_eq!(sources[0]["published_at"],"2026-12-04T16:00:00+08:00");
        assert_eq!(sources[0]["quote"],"11月27日收盘。");
        assert_eq!(sources[1]["sampled_at"],"2026-12-04T15:00:00+08:00");
        assert!(sources[1].get("event_date").is_none());
    }

    #[test]
    fn barge_clipped_stop_only_matches_isolated_clipped_stop_tails() {
        assert!(stop_words().contains("不想聊了"));
        assert!(is_barge_clipped_stop("聊了。"));
        assert!(is_barge_clipped_stop("说了！"));
        for normal in ["我们刚才聊了什么", "他说了不算", "继续聊", "再说一点"] {
            assert!(!is_barge_clipped_stop(normal), "{normal}");
        }
    }

    #[test]
    fn multi_tenant_owner_allowlist_and_immutable_room_binding() {
        assert!(matches_owner_with_env("owner", "owner", None));
        assert!(!matches_owner_with_env("tenant-02", "owner", None));
        assert!(matches_owner_with_env("tenant-02", "owner", Some("owner,tenant-02")));
        assert!(matches_owner_with_env("tenant-19", "owner", Some("*")));
        assert!(!matches_owner_with_env("Bad_Slug", "owner", Some("*")));

        let room = "pv-abcdef0123456789abcdef0123456789";
        assert!(register_room_owner(room, "tenant-02"));
        assert!(register_room_owner(room, "tenant-02"));
        assert!(!register_room_owner(room, "tenant-03"));
        assert_eq!(room_owner(room).as_deref(), Some("tenant-02"));
    }
}
