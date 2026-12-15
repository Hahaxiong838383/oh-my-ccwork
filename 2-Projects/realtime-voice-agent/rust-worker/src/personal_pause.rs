//! A definitive ASR segment can end before the speaker finishes a sentence.
use crate::{llm::LlmConfig, owned_task::OwnedTask, personal, turn::TurnGate, vad::VadEvent};
use reqwest::{Client, RequestBuilder};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const NORMAL_MS: u64 = 900;
const EXTENDED_MS: u64 = 2200;

fn stem(text: &str) -> &str {
    text.trim_end_matches(|ch: char| ch.is_whitespace() || "…,，、.。".contains(ch))
}

fn unfinished(text: &str) -> bool {
    let value = stem(text.trim());
    if value.is_empty()
        || value.chars().count() > 40
        || value.ends_with(['呢', '吗', '么', '？', '?'])
    {
        return false;
    }
    // Only fragments with an outstanding complement get extra silence. A short
    // city follow-up, a number or an acknowledgement uses the ordinary VAD gate.
    matches!(
        value,
        "我想" | "我想问" | "我想说" | "帮我" | "请问" | "我接到了" | "我收到了"
    ) || [
        "收到的是",
        "接到的是",
        "看到的是",
        "我想说的是",
        "我收到一个",
        "我收到了一个",
        "我刚看到一个",
        "帮我把",
        "我想问那个",
        "我想查那个",
        "我觉得这个",
        "正准备",
        "准备去",
    ]
    .iter()
    .any(|end| value.ends_with(end))
}

pub struct Pause {
    settings: Option<RequestBuilder>,
    loading: Option<(OwnedTask<()>, oneshot::Receiver<u64>)>,
    holding: bool,
    last_vad_end: Option<Instant>,
    heard_continuation: bool,
    window_ms: u64,
    two_pass_definite: bool,
}

impl Pause {
    pub fn new(config: Option<&LlmConfig>) -> Self {
        let settings = config
            .filter(|cfg| personal::voice_brain(cfg))
            .and_then(|cfg| {
                let client = Client::builder()
                    .timeout(Duration::from_millis(450))
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .ok()?;
                Some(
                    personal::with_owner_header(
                        client
                            .get(format!(
                                "{}/pause-window",
                                cfg.base_url.trim_end_matches('/')
                            ))
                            .bearer_auth(&cfg.api_key)
                            .header("x-personal-session", &cfg.room),
                        &cfg.room,
                    ),
                )
            });
        Self {
            settings,
            loading: None,
            holding: false,
            last_vad_end: None,
            heard_continuation: false,
            window_ms: NORMAL_MS,
            two_pass_definite: false,
        }
    }

    pub fn with_two_pass_definite(mut self, enabled: bool) -> Self {
        self.two_pass_definite = enabled;
        self
    }

    pub fn is_holding(&self) -> bool {
        self.holding
    }

    pub fn is_two_pass_definite(&self) -> bool {
        self.two_pass_definite
    }

    pub fn can_commit(&self, gate: &TurnGate, now: Instant) -> bool {
        let delay = if self.holding {
            Duration::from_millis(if self.heard_continuation || self.loading.is_some() {
                EXTENDED_MS
            } else {
                self.window_ms
            })
        } else {
            Duration::ZERO
        };
        if !self.holding && self.two_pass_definite {
            gate.can_commit_definite(now, delay)
        } else {
            gate.can_commit_after(now, delay)
        }
    }

    pub fn on_vad(&mut self, event: VadEvent, now: Instant) {
        match event {
            VadEvent::SpeechEnd => self.last_vad_end = Some(now),
            VadEvent::SpeechStart => {
                // The prefix final can arrive after the next speech onset.
                self.heard_continuation = self.last_vad_end.take().is_some_and(|end| {
                    now.saturating_duration_since(end) <= Duration::from_millis(EXTENDED_MS)
                });
            }
            VadEvent::None => {}
        }
    }

    pub fn on_final(&mut self, gate: &mut TurnGate, text: &str, control: bool, now: Instant) {
        if text.trim().is_empty() {
            return;
        }
        if self.holding && !gate.pending().is_empty() {
            let prefix = stem(gate.pending());
            let continuation = text.trim();
            let switches = ["算了", "不用了", "换个话题", "换个问题"]
                .iter()
                .any(|start| continuation.starts_with(start));
            let combined = if control || switches || continuation.starts_with(prefix) {
                continuation.to_owned()
            } else {
                let space = prefix.ends_with(|c: char| c.is_ascii_alphanumeric())
                    && continuation.starts_with(|c: char| c.is_ascii_alphanumeric());
                format!("{prefix}{}{continuation}", if space { " " } else { "" })
            };
            gate.replace_pending_final(&combined, now);
        } else {
            gate.on_final(text, now);
        }
        self.holding = !control && unfinished(gate.pending());
        self.loading = None;
        self.window_ms = NORMAL_MS;
        if self.holding {
            if let Some(request) = self.settings.as_ref().and_then(RequestBuilder::try_clone) {
                let (tx, rx) = oneshot::channel();
                let task = tokio::spawn(async move {
                    let Ok(response) = request.send().await else {
                        return;
                    };
                    let Ok(response) = response.error_for_status() else {
                        return;
                    };
                    let Ok(value) = response.json::<serde_json::Value>().await else {
                        return;
                    };
                    if let Some(ms @ (NORMAL_MS | EXTENDED_MS)) = value["pauseWindowMs"].as_u64() {
                        let _ = tx.send(ms);
                    }
                });
                self.loading = Some((OwnedTask::new(task), rx));
            }
        }
    }

    pub fn poll(&mut self, gate: &mut TurnGate, now: Instant) -> Option<crate::turn::CommitInfo> {
        if let Some((_, rx)) = &mut self.loading {
            match rx.try_recv() {
                Ok(ms) => {
                    self.window_ms = ms;
                    self.loading = None;
                }
                Err(oneshot::error::TryRecvError::Closed) => self.loading = None,
                Err(oneshot::error::TryRecvError::Empty) => {}
            }
        }
        let delay = if self.holding {
            Duration::from_millis(if self.heard_continuation || self.loading.is_some() {
                EXTENDED_MS
            } else {
                self.window_ms
            })
        } else {
            Duration::ZERO
        };
        let commit = if !self.holding && self.two_pass_definite {
            gate.poll_commit_definite(now, delay)
        } else {
            gate.poll_commit_after(now, delay)
        };
        if commit.is_some() {
            self.holding = false;
            self.last_vad_end = None;
            self.heard_continuation = false;
            self.loading = None;
        }
        commit
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gate() -> TurnGate {
        TurnGate::new(Duration::from_millis(320), Duration::from_millis(550), 0.35)
    }

    #[test]
    fn ten_split_utterances_hold_and_ten_short_questions_keep_original_deadline() {
        for (head, tail) in [
            ("我接到的是……", "一封信"),
            ("我收到的是", "一个包裹"),
            ("我看到的是", "蓝色灯光"),
            ("我想说的是", "周六出发"),
            ("我收到了一个", "水杯"),
            ("我刚看到一个", "新通知"),
            ("请帮我把", "音量调低"),
            ("我想问那个", "会议什么时候开始"),
            ("我觉得这个", "建议很好"),
            ("我正准备", "出门"),
        ] {
            let mut g = gate();
            let mut p = Pause::new(None);
            let t = Instant::now();
            p.on_final(&mut g, head, false, t);
            g.on_speech_end(t, Duration::ZERO);
            assert!(
                p.poll(&mut g, t + Duration::from_millis(650)).is_none(),
                "{head}"
            );
            g.on_speech_start();
            assert!(p.poll(&mut g, t + Duration::from_millis(1200)).is_none());
            let end = t + Duration::from_millis(1500);
            p.on_final(&mut g, tail, false, end);
            g.on_speech_end(end, Duration::ZERO);
            assert_eq!(
                p.poll(&mut g, end + Duration::from_millis(320))
                    .unwrap()
                    .text,
                format!("{}{tail}", stem(head))
            );
        }
        for text in [
            "北京呢",
            "北京呢？",
            "上海呢",
            "那广州呢",
            "深圳呢",
            "明天呢",
            "后天呢",
            "几点了",
            "多少度",
            "好",
        ] {
            let mut g = gate();
            let mut old = gate();
            let mut p = Pause::new(None);
            let t = Instant::now();
            p.on_final(&mut g, text, false, t);
            old.on_final(text, t);
            g.on_speech_end(t, Duration::ZERO);
            old.on_speech_end(t, Duration::ZERO);
            assert!(p.poll(&mut g, t + Duration::from_millis(319)).is_none());
            let at = t + Duration::from_millis(320);
            let new = p.poll(&mut g, at).unwrap();
            let baseline = old.poll_commit(at).unwrap();
            assert_eq!(
                (new.text, new.eou_delay),
                (baseline.text, baseline.eou_delay)
            );
        }
    }

    #[test]
    fn resumed_speech_holds_a_late_prefix_until_its_own_final_or_a_bounded_timeout() {
        for has_tail in [true, false] {
            let mut g = gate();
            let mut p = Pause::new(None);
            let t = Instant::now();
            let at = |ms| t + Duration::from_millis(ms);
            let silence = Duration::from_millis(320);
            // Times from the fixed 650 ms pause recording. The prefix final falls
            // inside the second speech segment and its nominal deadline is 3300 ms.
            for (ms, event) in [
                (480, VadEvent::SpeechStart),
                (1440, VadEvent::SpeechEnd),
                (1888, VadEvent::SpeechStart),
            ] {
                p.on_vad(event, at(ms));
                match event {
                    VadEvent::SpeechStart => g.on_speech_start(),
                    VadEvent::SpeechEnd => g.on_speech_end(at(ms), silence),
                    _ => unreachable!(),
                }
            }
            p.on_final(&mut g, "我接到的是", false, at(2080));
            p.on_vad(VadEvent::SpeechEnd, at(2720));
            g.on_speech_end(at(2720), silence);
            assert!(p.poll(&mut g, at(3300)).is_none());
            if has_tail {
                p.on_final(&mut g, "一封信", false, at(3360));
                assert_eq!(p.poll(&mut g, at(3400)).unwrap().text, "我接到的是一封信");
                assert!(p.poll(&mut g, at(4600)).is_none());
            } else {
                // A VAD-only noise burst produced no continuation transcript.
                assert!(p.poll(&mut g, at(4599)).is_none());
                assert_eq!(p.poll(&mut g, at(4600)).unwrap().text, "我接到的是");
            }
            // A completed follow-up in the same call keeps the ordinary deadline.
            p.on_vad(VadEvent::SpeechStart, at(4800));
            g.on_speech_start();
            p.on_final(&mut g, "北京呢", false, at(5000));
            p.on_vad(VadEvent::SpeechEnd, at(5200));
            g.on_speech_end(at(5200), Duration::ZERO);
            assert!(p.poll(&mut g, at(5519)).is_none());
            assert_eq!(p.poll(&mut g, at(5520)).unwrap().text, "北京呢");
        }
    }

    #[test]
    fn a_single_unfinished_segment_keeps_the_configured_pause() {
        let mut g = gate();
        let mut p = Pause::new(None);
        let t = Instant::now();
        p.on_vad(VadEvent::SpeechStart, t);
        g.on_speech_start();
        p.on_final(&mut g, "我收到的是", false, t);
        let end = t + Duration::from_millis(400);
        p.on_vad(VadEvent::SpeechEnd, end);
        g.on_speech_end(end, Duration::ZERO);
        assert!(p.poll(&mut g, end + Duration::from_millis(899)).is_none());
        assert_eq!(
            p.poll(&mut g, end + Duration::from_millis(900))
                .unwrap()
                .text,
            "我收到的是"
        );
    }

    #[tokio::test]
    async fn delayed_settings_preserve_extended_pause_and_clear_after_commit() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/pause-window", listener.local_addr().unwrap());
        let (unblock, wait) = oneshot::channel();
        let serving = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut header = [0; 2048];
            let size = socket.read(&mut header).await.unwrap();
            let header = std::str::from_utf8(&header[..size])
                .unwrap()
                .to_ascii_lowercase();
            assert!(header.starts_with("get /v1/pause-window "));
            assert!(header.contains("x-personal-session: room-test"));
            assert!(header.contains("authorization: bearer demo"));
            wait.await.unwrap();
            let body = r#"{"pauseWindowMs":2200}"#;
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        });
        let mut p = Pause::new(None);
        p.settings = Some(
            Client::new()
                .get(endpoint)
                .bearer_auth("demo")
                .header("x-personal-session", "room-test"),
        );
        let mut g = gate();
        let t = Instant::now();
        g.on_speech_end(t, Duration::ZERO);
        let late = t + Duration::from_millis(1300);
        p.on_final(&mut g, "我接到的是", false, late);
        assert!(
            p.poll(&mut g, late).is_none(),
            "late final must await the configured window"
        );
        unblock.send(()).unwrap();
        serving.await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while p.loading.is_some() {
                assert!(p.poll(&mut g, late).is_none());
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(p.poll(&mut g, t + Duration::from_millis(2199)).is_none());
        assert_eq!(
            p.poll(&mut g, t + Duration::from_millis(2200))
                .unwrap()
                .text,
            "我接到的是"
        );
        let later = t + Duration::from_secs(3);
        p.on_final(&mut g, "北京呢", false, later);
        g.on_speech_end(later, Duration::ZERO);
        assert!(p.loading.is_none());
        assert!(p.poll(&mut g, later + Duration::from_millis(320)).is_some());
    }

    #[test]
    fn repeated_asr_prefix_and_stop_do_not_duplicate_or_swallow_text() {
        for (end, control) in [
            ("我接到的是快件", false),
            ("退出", true),
            ("换个话题，北京几点", false),
        ] {
            let mut g = gate();
            let mut p = Pause::new(None);
            let t = Instant::now();
            p.on_final(&mut g, "我接到的是……", false, t);
            p.on_final(&mut g, end, control, t);
            g.on_speech_end(t, Duration::ZERO);
            assert_eq!(
                p.poll(&mut g, t + Duration::from_secs(1)).unwrap().text,
                end
            );
        }
    }

    #[test]
    fn two_pass_definite_commits_complete_utterance_at_min_delay_despite_low_eot_prob() {
        let mut g = gate();
        let mut p = Pause::new(None).with_two_pass_definite(true);
        let t = Instant::now();
        g.on_speech_start();
        g.on_eot_prob(0.08);
        g.on_speech_end(t, Duration::ZERO);
        let final_at = t + Duration::from_millis(460);
        p.on_final(&mut g, "啊不用不用", false, final_at);
        // Complete utterance with two-pass definite commits immediately once >= min_delay (320ms)
        let info = p.poll(&mut g, final_at + Duration::from_millis(1)).expect("fast definite commit");
        assert_eq!(info.text, "啊不用不用");

        // Unfinished fragment still holds for full 900ms window!
        let mut g2 = gate();
        let mut p2 = Pause::new(None).with_two_pass_definite(true);
        g2.on_speech_start();
        g2.on_eot_prob(0.08);
        g2.on_speech_end(t, Duration::ZERO);
        p2.on_final(&mut g2, "我收到的是", false, t + Duration::from_millis(400));
        assert!(p2.poll(&mut g2, t + Duration::from_millis(899)).is_none());
        assert_eq!(p2.poll(&mut g2, t + Duration::from_millis(900)).unwrap().text, "我收到的是");
    }
}
