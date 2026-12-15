//! S1 v3 投机重叠触发器(逐语义对齐 volc_stt._pf_on_frame/_pf_should_fire):
//! 触发时钟挂用户音频——「连续静音 ≥ silence_ms」+「尾句 interim 文本静止 ≥ quiet_ms」
//! +「interim 最后一次更新落在静音期内」三条件即 fire,提前跑 LLM 藏进判停。
//! 每句段一次(definite 提交后重置);VOLC_PREFLIGHT_ENABLED=0 整体关闭。

pub struct PreflightConfig {
    pub enabled: bool,
    pub silence_ms: f64,
    pub text_quiet_ms: f64,
    pub silence_amp: f64,
}

impl PreflightConfig {
    pub fn from_env() -> Self {
        let f = |k: &str, d: f64| std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);
        Self {
            enabled: std::env::var("VOLC_PREFLIGHT_ENABLED").map(|v| v == "1").unwrap_or(true),
            silence_ms: f("VOLC_PREFLIGHT_SILENCE_MS", 180.0),
            text_quiet_ms: f("VOLC_PREFLIGHT_TEXT_QUIET_MS", 150.0),
            silence_amp: f("VOLC_PREFLIGHT_SILENCE_AMP", 250.0),
        }
    }
}

/// PCM16 帧平均绝对幅度(说话 ~1000+,底噪/静音 <~200)。
pub fn mean_abs_amp(samples: &[i16]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: u64 = samples.iter().map(|&s| (i32::from(s)).unsigned_abs() as u64).sum();
    sum as f64 / samples.len() as f64
}

/// 触发判定(纯函数,对齐 _pf_should_fire 四条件)。
pub fn should_fire(
    tail_nonempty: bool,
    silence_since_ms: Option<f64>,
    last_change_ms: f64,
    now_ms: f64,
    silence_ms: f64,
    text_quiet_ms: f64,
) -> bool {
    let Some(since) = silence_since_ms else { return false };
    tail_nonempty
        && (now_ms - since) >= silence_ms
        && (now_ms - last_change_ms) >= text_quiet_ms
        && last_change_ms >= since
}

pub struct PreflightGate {
    cfg: PreflightConfig,
    silence_since_ms: Option<f64>,
    last_text: String,
    last_change_ms: f64,
    last_packet_ms: f64,
    sent: bool,
}

impl PreflightGate {
    pub fn new(cfg: PreflightConfig) -> Self {
        Self {
            cfg,
            silence_since_ms: None,
            last_text: String::new(),
            last_change_ms: 0.0,
            last_packet_ms: 0.0,
            sent: false,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.cfg.enabled
    }

    /// interim 更新(canonical 文本)。
    /// 即使标点补齐后 canonical 文本未变,也刷新 `last_packet_ms` 以确认静音期内上游仍在推进。
    pub fn on_interim(&mut self, text: &str, now_ms: f64) {
        if !self.cfg.enabled || text.is_empty() {
            return;
        }
        self.last_packet_ms = now_ms;
        if text == self.last_text {
            return;
        }
        self.last_text = text.to_string();
        self.last_change_ms = now_ms;
    }

    /// definite 提交后:下个句段重新允许投机,静音起点清零(防 definite 间隙误触发)。
    pub fn reset(&mut self) {
        self.last_text.clear();
        self.last_change_ms = 0.0;
        self.last_packet_ms = 0.0;
        self.silence_since_ms = None;
        self.sent = false;
    }

    /// 逐帧喂音频;fire 时返回 (投机文本, 静音时长ms, 文本静止时长ms)。
    pub fn on_frame(&mut self, samples: &[i16], now_ms: f64) -> Option<(String, f64, f64)> {
        self.on_frame_inner(samples, now_ms, None)
    }

    /// 私人房间结合 Silero VAD 语音态抑制手机免提底噪/空调底噪(非人声且幅度未达强瞬态时不打断静音累积)。
    pub fn on_frame_with_vad(
        &mut self,
        samples: &[i16],
        now_ms: f64,
        vad_active: bool,
    ) -> Option<(String, f64, f64)> {
        self.on_frame_inner(samples, now_ms, Some(vad_active))
    }

    fn on_frame_inner(
        &mut self,
        samples: &[i16],
        now_ms: f64,
        vad_active: Option<bool>,
    ) -> Option<(String, f64, f64)> {
        if !self.cfg.enabled || self.sent {
            return None;
        }
        let amp = mean_abs_amp(samples);
        let is_speech = match vad_active {
            Some(true) => amp >= self.cfg.silence_amp,
            Some(false) => amp >= self.cfg.silence_amp * 4.5,
            None => amp >= self.cfg.silence_amp,
        };
        if is_speech {
            self.silence_since_ms = None; // 出声中,静音计时清零
            return None;
        }
        let since = *self.silence_since_ms.get_or_insert(now_ms);
        if since == now_ms {
            return None;
        }
        // 关键解耦(2026-12-11 S24 实测修复):
        // 1. 文本静止时长必须只锚定 `self.last_change_ms`——40ms 分片下静音期内火山每 40~80ms
        //    会回推文本未变的尾句 Interim 刷新 `last_packet_ms`,若把 `last_packet_ms` 当成文本变更时间
        //    会导致 `now_ms - last_change_ms` 恒为 40~80ms < 150ms,把 S1v3 100% 饿死;
        // 2. 上游新鲜度用 `fresh_anchor_ms = max(last_change_ms, last_packet_ms)`:只要静音期内(或紧邻
        //    静音起点前 ≤35ms)收到过任意一次 ASR 包,即证明火山流未滞后在更早半句。
        let fresh_anchor_ms = self.last_change_ms.max(self.last_packet_ms);
        let fresh_tol_ms = if vad_active.is_some() { 280.0 } else { 35.0 };
        let upstream_fresh = fresh_anchor_ms + fresh_tol_ms >= since;
        if !self.last_text.is_empty()
            && upstream_fresh
            && (now_ms - since) >= self.cfg.silence_ms
            && (now_ms - self.last_change_ms) >= self.cfg.text_quiet_ms
        {
            self.sent = true;
            return Some((self.last_text.clone(), now_ms - since, now_ms - self.last_change_ms));
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> PreflightConfig {
        PreflightConfig { enabled: true, silence_ms: 180.0, text_quiet_ms: 150.0, silence_amp: 250.0 }
    }

    #[test]
    fn fires_after_silence_and_text_quiet() {
        let mut g = PreflightGate::new(cfg());
        let loud = vec![2000i16; 160];
        let quiet = vec![10i16; 160];
        g.on_frame(&loud, 0.0); // 说话中
        g.on_interim("今天天气", 100.0);
        // 静音从 110ms 起累积;interim 更新落在静音期内(120ms)
        assert!(g.on_frame(&quiet, 110.0).is_none());
        g.on_interim("今天天气怎么样", 120.0);
        assert!(g.on_frame(&quiet, 200.0).is_none()); // 静音 90ms 不够
        let fired = g.on_frame(&quiet, 300.0); // 静音 190ms + 文本静止 180ms
        let (text, sil, quiet_ms) = fired.expect("fire");
        assert_eq!(text, "今天天气怎么样");
        assert!(sil >= 180.0 && quiet_ms >= 150.0);
        // 每句段只 fire 一次
        assert!(g.on_frame(&vec![10i16; 160], 400.0).is_none());
    }

    #[test]
    fn stale_interim_before_silence_never_fires() {
        // Python 条件④:interim 最后更新早于静音起点=火山滞后半句,不可信
        let mut g = PreflightGate::new(cfg());
        g.on_interim("半句", 50.0);
        let quiet = vec![0i16; 160];
        g.on_frame(&quiet, 100.0); // 静音起点 100ms > last_change 50ms
        assert!(g.on_frame(&quiet, 400.0).is_none());
    }

    #[test]
    fn speech_resets_silence_clock() {
        let mut g = PreflightGate::new(cfg());
        g.on_interim("你好", 10.0);
        let quiet = vec![0i16; 160];
        let loud = vec![3000i16; 160];
        g.on_frame(&quiet, 20.0);
        g.on_frame(&loud, 100.0); // 又出声:静音计时清零
        assert!(g.on_frame(&quiet, 120.0).is_none()); // 新静音窗起点 120
        // 火山停说后补回调的尾字更新落在静音期内(条件④)
        g.on_interim("你好呀", 130.0);
        assert!(g.on_frame(&quiet, 250.0).is_none()); // 静音仅 130ms 不够
        assert!(g.on_frame(&quiet, 310.0).is_some()); // 静音 190ms+文本静止 180ms
    }

    #[test]
    fn duplicate_canonical_interim_during_silence_refreshes_packet_clock_and_fires() {
        let mut g = PreflightGate::new(cfg());
        let quiet = vec![0i16; 160];
        // 尾字在静音前 60ms 已出,静音期内火山补发带标点帧(canonical 后文本相同)
        g.on_interim("你有什么用", 40.0);
        assert!(g.on_frame(&quiet, 100.0).is_none());
        g.on_interim("你有什么用", 140.0);
        assert!(g.on_frame(&quiet, 260.0).is_none()); // 静音 160ms < 180ms
        let (text, sil, quiet_ms) = g.on_frame(&quiet, 290.0).expect("fire after silence");
        assert_eq!(text, "你有什么用");
        assert!(sil >= 180.0 && quiet_ms >= 150.0);
    }

    #[test]
    fn continuous_40ms_unchanged_interim_during_silence_does_not_starve_fire() {
        let mut g = PreflightGate::new(cfg());
        let loud = vec![2200i16; 160];
        let quiet = vec![20i16; 160];
        g.on_frame(&loud, 0.0);
        g.on_interim("你讲一个290字的故事", 80.0);
        assert!(g.on_frame(&quiet, 100.0).is_none()); // 静音起点 100ms
        for t in [140.0, 180.0, 220.0, 260.0] {
            g.on_interim("你讲一个290字的故事", t);
            assert!(g.on_frame(&quiet, t).is_none());
        }
        let (text, sil, quiet_ms) = g.on_frame(&quiet, 285.0).expect("must fire despite 40ms unchanged interims");
        assert_eq!(text, "你讲一个290字的故事");
        assert!(sil >= 180.0 && quiet_ms >= 200.0);
    }

    #[test]
    fn vad_inactive_comfort_noise_above_250_amp_still_accumulates_silence() {
        let mut g = PreflightGate::new(cfg());
        let speech = vec![2400i16; 160];
        let comfort_noise = vec![420i16; 160]; // > 250 silence_amp, < 1125 (250*4.5)
        g.on_frame_with_vad(&speech, 0.0, true);
        g.on_interim("就想一个周末放松的点子吧", 90.0);
        assert!(g.on_frame_with_vad(&comfort_noise, 100.0, false).is_none());
        g.on_interim("就想一个周末放松的点子吧", 150.0);
        // 若 VAD 判为人声则同样重置静音计时
        let mut g_active = PreflightGate::new(cfg());
        g_active.on_interim("就想一个周末放松的点子吧", 90.0);
        g_active.on_frame_with_vad(&comfort_noise, 100.0, false);
        assert!(g_active.on_frame_with_vad(&comfort_noise, 290.0, true).is_none());
        // VAD 判为非人声时正常在 180ms 静音后触发投机
        let (text, sil, _) = g.on_frame_with_vad(&comfort_noise, 290.0, false).expect("fire over comfort noise");
        assert_eq!(text, "就想一个周末放松的点子吧");
        assert!(sil >= 180.0);
    }

    #[test]
    fn bigmodel_async_vowel_tail_interim_before_vad_drop_still_fires() {
        let mut g = PreflightGate::new(cfg());
        let speech = vec![2400i16; 160];
        let comfort_noise = vec![420i16; 160];
        g.on_frame_with_vad(&speech, 0.0, true);
        // bigmodel_async emits final syllable interim while trailing vowel is still decaying (t=100ms)
        g.on_interim("哎我们认识多久了", 100.0);
        // Vowel tail drops below VAD at t=260ms (+160ms > old 35ms window, within 280ms); no further packets during silence
        assert!(g.on_frame_with_vad(&comfort_noise, 260.0, false).is_none());
        let (text, sil, quiet_ms) = g.on_frame_with_vad(&comfort_noise, 445.0, false).expect("must fire on bigmodel_async vowel tail");
        assert_eq!(text, "哎我们认识多久了");
        assert!(sil >= 180.0 && quiet_ms >= 340.0);
    }
}
