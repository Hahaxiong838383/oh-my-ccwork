//! Private calendar operations run on the owner's selected handset calendar.
use livekit::prelude::{LocalParticipant, PerformRpcData};
use serde_json::{Value, json};
use std::time::Duration;

pub fn intent(text: &str, pending: bool) -> bool {
    let t = text.trim().trim_matches(['。', '！', '？', '!', '?']);
    if t.len() > 450
        || [
            "如果",
            "假设",
            "举例",
            "怎么用",
            "什么意思",
            "能不能教",
            "怎么预约",
        ]
        .iter()
        .any(|v| t.contains(v))
    {
        return false;
    }
    if pending
        && ["改到", "改为", "改在", "挪到", "移到", "改约"]
            .iter()
            .any(|v| t.starts_with(v))
    {
        return true;
    }
    (t.contains("日程") || t.contains("日历") || t.contains("预约"))
        && [
            "请",
            "帮我",
            "麻烦",
            "给我",
            "我想",
            "我要",
            "我需要",
            "在",
            "把",
            "查",
            "看",
            "改",
            "取消",
            "确认",
            "安排",
            "新建",
            "添加",
            "创建",
            "记",
            "预约",
            "今天",
            "明天",
            "后天",
            "本周",
            "周",
            "下周",
            "日历",
            "日程",
        ]
        .iter()
        .any(|v| t.starts_with(v))
}
pub async fn answer(lp: &LocalParticipant, device: &str, text: &str, turn: u64) -> (String, bool) {
    let request = json!({"id":uuid::Uuid::new_v4().simple().to_string(),"turn":turn,"text":text});
    let call = PerformRpcData::new(device, "personal.calendar.voice.v1")
        .with_payload(request.to_string())
        .with_max_round_trip_latency(Duration::from_millis(1100))
        .with_response_timeout(Duration::from_secs(4));
    if let Ok(raw) = lp.perform_rpc(call).await
        && let Ok(v) = serde_json::from_str::<Value>(&raw)
        && v["handled"] == true
        && let Some(reply) = v["text"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.chars().count() <= 600)
    {
        return (reply.to_owned(), v["active"] == true);
    }
    (
        "没有取得这台手机的日历回执，可以打开手机工具查看。".into(),
        false,
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_explicit_commands_or_adjacent_reschedules() {
        for q in [
            "下周二下午三点预约产品复盘，半小时",
            "确认预约",
            "查询今天的日程",
        ] {
            assert!(intent(q, false));
        }
        assert!(!intent("如果预约会议会怎么样", true));
        assert!(!intent("改到十七点", false));
        assert!(intent("改到十七点", true));
        assert!(!intent("我在日历上画了一朵花", true));
    }
}
