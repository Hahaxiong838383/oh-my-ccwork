//! 设备命令固定短句的「追加」语义(2b 合同 v2 §3.4:result 回来后固定短句**追加**在 LLM 回复之后;
//! 用户抢话即取消)。2026-09-03 M1 实证:回复还在播时直接 start_turn(Say) 会与在播轮抢同一音频源
//! → `capture_frame InvalidState`,短句一帧没播、回复被截。本槽把短句压到当前轮自然播完(PlayedOut)后再开播。
use std::time::{Duration, Instant};

#[derive(Debug, Default)]
pub struct DeferredSay {
    slot: Option<String>,
    /// v532 语令成功退房合并窗:Android 在上报 `device.command.result(succeeded, spoken_locally=false)` 后
    /// 往往在 1~120ms 内紧跟发 `cancel(reason=device_command_completed)` 退房。若收到 result 当毫秒立刻起讯飞
    /// TTS，每次单轮控设退房都会白废 1 条预热 WS 连接与 1 次合成请求。
    /// 在此缓冲极短窗口(默认 140ms)：若窗内收到 cancel 则零 TTS 消耗直接抑制；若到期未退房则原样开播。
    coalesce: Option<(Instant, String)>,
}

impl DeferredSay {
    /// agent 轮在播 → 暂存(新覆盖旧)返回 None;空闲 → 原样返回让调用方立刻开播。
    pub fn offer(&mut self, turn_in_flight: bool, text: String) -> Option<String> {
        self.coalesce = None;
        if turn_in_flight {
            self.slot = Some(text);
            None
        } else {
            Some(text)
        }
    }

    /// 针对 `succeeded` 设备确认语挂载退房合并窗：`window == 0` 退化为 `offer` 立即返回；
    /// `turn_in_flight` 时直接入 `slot` 等当前轮播完；空闲时挂入 `coalesce` 等 `poll_coalesced` 到期或被 `cancel` 抑制。
    pub fn arm_exit_coalesce(
        &mut self,
        turn_in_flight: bool,
        text: String,
        now: Instant,
        window: Duration,
    ) -> Option<String> {
        if window.is_zero() || turn_in_flight {
            return self.offer(turn_in_flight, text);
        }
        self.coalesce = Some((now + window, text));
        None
    }

    /// 主循环 tick 轮询合并窗是否到期；到期则走 `offer` 语义释放播报。
    pub fn poll_coalesced(&mut self, turn_in_flight: bool, now: Instant) -> Option<String> {
        if self.coalesce.as_ref().is_some_and(|(dl, _)| now >= *dl) {
            let (_, text) = self.coalesce.take().unwrap();
            return self.offer(turn_in_flight, text);
        }
        None
    }

    /// 收到 `cancel` 时优先抑制尚未发往 TTS 的合并窗短句；返回是否抑制了一条待播短句。
    pub fn cancel_coalesced(&mut self) -> bool {
        self.coalesce.take().is_some()
    }

    /// 当前轮自然播完 → 取出追加播放。
    pub fn take_on_played_out(&mut self) -> Option<String> {
        self.slot.take()
    }

    /// 用户抢话/硬打断/新命令 → 作废(合同:用户抢话走短促桶取消)。返回是否真丢了一条。
    pub fn clear_on_abort(&mut self) -> bool {
        let had_slot = self.slot.take().is_some();
        let had_coalesce = self.coalesce.take().is_some();
        had_slot || had_coalesce
    }

    pub fn is_some(&self) -> bool {
        self.slot.is_some() || self.coalesce.is_some()
    }

    pub fn coalesce_deadline(&self) -> Option<Instant> {
        self.coalesce.as_ref().map(|(dl, _)| *dl)
    }
}

/// 2026-09-03 口径（川哥拍板，回执 A 增量提案）：成功态短句在慢路回复之后显迟且重复——
/// `succeeded` 且命令来自 L2（LLM 回复本身已认领动作）且 result 到达时回复仍在播 → 不追加成功句（灯已变 + 回复已说）；
/// 失败 / 边界 / already_applied / 超时 仍追加（必须纠正 LLM 的乐观回复）；L1 快路无 LLM 回复，成功句照播。
pub fn success_reply_silent(status: &str, lane: &str, turn_in_flight: bool) -> bool {
    status == "succeeded" && lane == "L2" && turn_in_flight
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_says_now_busy_defers_until_played_out() {
        let mut d = DeferredSay::default();
        assert_eq!(d.offer(false, "好，调了一点".into()), Some("好，调了一点".into()));
        assert!(!d.is_some());
        assert_eq!(d.offer(true, "好，调了一点".into()), None);
        assert!(d.is_some());
        assert_eq!(d.take_on_played_out(), Some("好，调了一点".into()));
        assert_eq!(d.take_on_played_out(), None, "取一次即清");
    }

    #[test]
    fn success_silent_only_for_l2_with_reply_in_flight() {
        assert!(success_reply_silent("succeeded", "L2", true), "慢路成功且回复在播=静默");
        assert!(!success_reply_silent("succeeded", "L2", false), "回复已播完/被打断=照说");
        assert!(!success_reply_silent("succeeded", "L1", true), "快路无 LLM 回复=照说");
        for st in ["already_applied", "rejected", "failed", "timeout"] {
            assert!(!success_reply_silent(st, "L2", true), "{st} 必须追加纠正");
        }
    }

    #[test]
    fn newer_overrides_and_abort_drops() {
        let mut d = DeferredSay::default();
        d.offer(true, "好的，正在调整".into());
        d.offer(true, "好，调了一点".into());
        assert_eq!(d.take_on_played_out(), Some("好，调了一点".into()), "新覆盖旧");
        d.offer(true, "刚刚没有调成功，再试一次吧".into());
        assert!(d.clear_on_abort(), "抢话作废");
        assert!(!d.clear_on_abort());
        assert_eq!(d.take_on_played_out(), None);
    }

    #[test]
    fn exit_coalesce_suppresses_tts_on_fast_cancel_and_speaks_after_grace() {
        let t0 = Instant::now();
        let win = Duration::from_millis(140);
        let mut d = DeferredSay::default();

        // 1. 窗内收到 cancel（如 v532 实测 28~118ms）→ 直接抑制，零 TTS 调用
        assert_eq!(d.arm_exit_coalesce(false, "好嘞，调好啦".into(), t0, win), None);
        assert!(d.is_some());
        assert_eq!(d.poll_coalesced(false, t0 + Duration::from_millis(80)), None);
        assert!(d.cancel_coalesced(), "窗内 cancel 应命中并抑制待播短句");
        assert!(!d.cancel_coalesced());
        assert_eq!(d.poll_coalesced(false, t0 + Duration::from_millis(200)), None);

        // 2. 非退房会话（140ms 内无 cancel）→ 到期正常释放播报
        assert_eq!(d.arm_exit_coalesce(false, "好的，已经调好了".into(), t0, win), None);
        assert_eq!(d.poll_coalesced(false, t0 + Duration::from_millis(139)), None);
        assert_eq!(
            d.poll_coalesced(false, t0 + Duration::from_millis(140)),
            Some("好的，已经调好了".into())
        );
        assert!(!d.is_some());

        // 3. window=0（环境变量关闭合并窗）→ 0ms 立即返回原行为
        assert_eq!(
            d.arm_exit_coalesce(false, "好嘞，调好啦".into(), t0, Duration::ZERO),
            Some("好嘞，调好啦".into())
        );
    }
}
