//! In-memory playback bookmark for the authenticated personal room. An audio turn
//! owns the PCM. No model call, text command, database, or TTS replay is involved.
use crate::playout::PlayoutControl;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

pub type Boundaries = Arc<Mutex<Vec<(usize, u64)>>>;
const RATE: u64 = crate::tts_volc::TTS_SAMPLE_RATE as u64;

#[derive(Clone, Default)]
pub struct Clock(Arc<Mutex<PlaybackClock>>);
#[derive(Default)]
struct PlaybackClock {
    cursor: u64,
    deadline: Option<Instant>,
    held: Option<u64>,
    floor: u64,
    end: Option<u64>,
}
impl PlaybackClock {
    fn played(&self) -> u64 {
        if let Some(sample) = self.held {
            return sample;
        }
        let tail = self.deadline.map_or(Duration::ZERO, |t| {
            t.saturating_duration_since(Instant::now())
        });
        self.cursor
            .saturating_sub((tail.as_secs_f64() * RATE as f64).ceil() as u64)
    }
}
impl Clock {
    pub fn played(&self) -> u64 {
        self.0.lock().unwrap().played()
    }
    pub fn captured(&self, end: u64, count: usize, floor: u64) {
        let mut c = self.0.lock().unwrap();
        c.cursor = end;
        c.floor = floor;
        if c.held.is_none() {
            let now = Instant::now();
            let tail = c.deadline.unwrap_or(now).max(now);
            c.deadline = Some(tail + Duration::from_secs_f64(count as f64 / RATE as f64));
        }
    }
    pub fn closed(&self, end: u64) {
        self.0.lock().unwrap().end = Some(end);
    }
    pub fn seek(&self, offset: u64) {
        let mut c = self.0.lock().unwrap();
        c.cursor = offset;
        c.held = None;
        c.deadline = None;
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Gate {
    pub serial: u64,
    pub held: bool,
    pub from: u64,
}

struct Pause {
    id: String,
    sid: String,
    index: usize,
    offset: u64,
    tagged: bool,
    resumed: Option<String>,
}

pub struct Answer {
    pub state: &'static str,
    pub pause_id: String,
    pub index: Option<usize>,
}
impl Answer {
    fn missing(id: &str) -> Self {
        Self {
            state: "unavailable",
            pause_id: id.to_owned(),
            index: None,
        }
    }
    fn for_pause(state: &'static str, p: &Pause) -> Self {
        Self {
            state,
            pause_id: p.id.clone(),
            index: Some(p.index),
        }
    }
}
struct Active {
    id: u64,
    source: NativeAudioSource,
    ctl: PlayoutControl,
    progress: Boundaries,
    clock: Clock,
    gate: watch::Sender<Gate>,
    pauses: Vec<Pause>,
    refused: Vec<String>,
}
#[derive(Clone, Default)]
pub struct RoomPlayback(Arc<Mutex<Option<Active>>>);
impl RoomPlayback {
    pub fn register(
        &self,
        id: u64,
        source: NativeAudioSource,
        ctl: PlayoutControl,
        progress: Boundaries,
        clock: Clock,
    ) -> watch::Receiver<Gate> {
        let (gate, rx) = watch::channel(Gate::default());
        *self.0.lock().unwrap() = Some(Active {
            id,
            source,
            ctl,
            progress,
            clock,
            gate,
            pauses: Vec::new(),
            refused: Vec::new(),
        });
        rx
    }
    // A pending hold or seek wins a race with natural end-of-track. The caller
    // observing the new gate restarts the drain deadline after replay.
    pub fn finish(&self, id: u64, serial: u64) -> bool {
        let mut active = self.0.lock().unwrap();
        if let Some(a) = active.as_ref().filter(|a| a.id == id) {
            let gate = *a.gate.borrow();
            if gate.held || gate.serial != serial {
                return false;
            }
            active.take();
        }
        true
    }
    pub fn pause(
        &self,
        sid: &str,
        turn: Option<u64>,
        id: &str,
        pause_id: Option<&str>,
        last: i64,
        next: usize,
    ) -> Answer {
        let mut active = self.0.lock().unwrap();
        let Some(a) = active
            .as_mut()
            .filter(|a| Some(a.id) == turn && !a.ctl.aborted() && !a.gate.is_closed())
        else {
            return Answer::missing(id);
        };
        if a.refused.iter().any(|old| old == id)
            || pause_id.is_some_and(|p| p != id)
            || last.checked_add(1).and_then(|n| usize::try_from(n).ok()) != Some(next)
        {
            return Answer::missing(id);
        }
        if let Some(previous) = a.pauses.iter().find(|p| p.id == id) {
            if previous.sid == sid && previous.resumed.is_none() {
                return Answer::for_pause("paused", previous);
            }
            return Answer::missing(id);
        }
        if a.gate.borrow().held {
            if a.refused.len() < 64 {
                a.refused.push(id.to_owned());
            }
            return Answer::missing(id);
        }
        let mut clock = a.clock.0.lock().unwrap();
        let played = clock.played();
        let progress = a.progress.lock().unwrap();
        let mut last_chars = 0;
        let mut complete = 0;
        let mut start = 0;
        for &(chars, end) in progress.iter() {
            if chars > last_chars {
                if end > played || complete == next {
                    break;
                }
                complete += 1;
            }
            last_chars = chars;
            start = end;
        }
        if clock.end.is_some_and(|end| start >= end) {
            return Answer::missing(id);
        }
        if start < clock.floor
            || start > clock.cursor
            || a.pauses.len() >= 64
            || a.refused.len() >= 64
        {
            // A genuine interrupt must still stop output when its audio cannot be replayed.
            a.ctl.abort();
            a.source.clear_buffer();
            return Answer::missing(id);
        }
        clock.held = Some(played);
        a.source.clear_buffer();
        a.gate.send_modify(|g| {
            g.serial += 1;
            g.held = true;
            g.from = start;
        });
        a.pauses.push(Pause {
            id: id.into(),
            sid: sid.into(),
            index: complete,
            offset: start,
            tagged: pause_id.is_some(),
            resumed: None,
        });
        Answer::for_pause("paused", a.pauses.last().unwrap())
    }
    pub fn resume(
        &self,
        sid: &str,
        turn: Option<u64>,
        id: &str,
        requested: Option<&str>,
    ) -> Answer {
        let mut active = self.0.lock().unwrap();
        let Some(a) = active
            .as_mut()
            .filter(|a| Some(a.id) == turn && !a.ctl.aborted() && !a.gate.is_closed())
        else {
            return Answer::missing(requested.unwrap_or(id));
        };
        let missing = Answer::missing(requested.filter(|s| s.len() == 32).unwrap_or(id));
        if a.refused.iter().any(|old| old == id) {
            return missing;
        }
        let valid = a.pauses.last().is_some_and(|p| {
            p.sid == sid
                && requested.map_or(!p.tagged, |key| key == p.id)
                && !a.pauses.iter().any(|known| {
                    known.id == id || (known.id != p.id && known.resumed.as_deref() == Some(id))
                })
                && p.resumed.as_deref().is_none_or(|seen| seen == id)
        });
        if !valid {
            if a.refused.len() >= 64 {
                a.ctl.abort();
                a.source.clear_buffer();
                return missing;
            }
            a.refused.push(id.into());
            return missing;
        }
        Answer::for_pause("resumed", a.pauses.last().unwrap())
    }
    // Called only after the reliable acknowledgement has been published. A
    // late duplicate or a newer turn can never release the same gate twice.
    pub fn release(&self, sid: &str, turn: Option<u64>, id: &str, pause_id: &str) {
        let mut active = self.0.lock().unwrap();
        let Some(a) = active
            .as_mut()
            .filter(|a| Some(a.id) == turn && !a.ctl.aborted())
        else {
            return;
        };
        let Some(p) = a
            .pauses
            .last_mut()
            .filter(|p| p.id == pause_id && p.sid == sid && p.resumed.is_none())
        else {
            return;
        };
        a.source.clear_buffer();
        p.resumed = Some(id.into());
        a.gate.send_modify(|g| {
            g.serial += 1;
            g.held = false;
            g.from = p.offset;
        });
    }
    /// The first poll submits the native frame synchronously. Serialize it with
    /// the room hold/clear and cancellation so a failed old frame cannot re-enter
    /// the shared audio source during its 300ms retry window.
    pub fn submit<T>(&self, turn: u64, serial: u64, write: impl FnOnce() -> T) -> Option<T> {
        let active = self.0.lock().unwrap();
        let a = active
            .as_ref()
            .filter(|a| a.id == turn && !a.ctl.aborted())?;
        let gate = a.gate.borrow();
        if gate.held || gate.serial != serial {
            return None;
        }
        Some(write())
    }
    pub fn cancel(&self, turn: u64) {
        let mut active = self.0.lock().unwrap();
        if active.as_ref().is_some_and(|a| a.id == turn) {
            let a = active.take().unwrap();
            a.ctl.abort();
            a.source.clear_buffer();
        }
    }
    pub fn forget_peer(&self, sid: &str) {
        let mut active = self.0.lock().unwrap();
        if active
            .as_ref()
            .is_some_and(|a| a.pauses.last().is_some_and(|p| p.sid == sid))
        {
            let a = active.take().unwrap();
            a.ctl.abort();
            a.source.clear_buffer();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (
        RoomPlayback,
        Clock,
        watch::Receiver<Gate>,
        (watch::Receiver<bool>, watch::Receiver<bool>),
    ) {
        let room = RoomPlayback::default();
        let (guards, ctl) = crate::playout::test_control();
        let boundaries = Arc::new(Mutex::new(vec![(10, 100), (20, 200), (30, 300)]));
        let clock = Clock::default();
        clock.captured(160, 0, 0);
        let gate = room.register(
            1,
            NativeAudioSource::new(Default::default(), RATE as u32, 1, 200),
            ctl,
            boundaries,
            clock.clone(),
        );
        (room, clock, gate, guards)
    }
    #[tokio::test]
    async fn partial_final_cannot_skip_a_sentence_and_ack_precedes_resume() {
        let (room, _clock, gate, _guards) = fixture();
        let held = room.pause("sid", Some(1), "new", Some("new"), 1, 2);
        assert_eq!((held.state, held.index), ("paused", Some(1)));
        assert_eq!(gate.borrow().from, 100);
        let r = room.resume("sid", Some(1), "resume", Some("new"));
        assert_eq!(r.state, "resumed");
        assert!(gate.borrow().held);
        room.release("sid", Some(1), "resume", "new");
        let serial = gate.borrow().serial;
        assert!(!gate.borrow().held);
        room.release("sid", Some(1), "resume", "new");
        assert_eq!(gate.borrow().serial, serial);
        assert_eq!(
            room.pause("sid", Some(1), "new", Some("new"), 1, 2).state,
            "unavailable"
        );
        assert_eq!(
            room.pause("sid", Some(1), "newer", Some("newer"), 0, 1)
                .state,
            "paused"
        );
        assert_eq!(
            room.resume("sid", Some(1), "resume", Some("new")).state,
            "unavailable"
        );
        room.release("sid", Some(1), "resume", "new");
        assert!(gate.borrow().held);
    }
    #[tokio::test]
    async fn wrong_sid_room_turn_and_early_resume_never_revive_playback() {
        let (room, _, gate, _guards) = fixture();
        assert_eq!(
            room.resume("sid", Some(1), "early", Some("earlier-hold"))
                .state,
            "unavailable"
        );
        assert_eq!(room.pause("sid", Some(1), "p", None, 0, 1).state, "paused");
        assert_eq!(
            room.resume("sid", Some(1), "early", Some("earlier-hold"))
                .state,
            "unavailable"
        );
        assert_eq!(
            room.resume("another", Some(1), "foreign", Some("p")).state,
            "unavailable"
        );
        assert_eq!(
            room.resume("sid", Some(2), "wrong", Some("p")).state,
            "unavailable"
        );
        assert_eq!(
            RoomPlayback::default()
                .resume("sid", Some(1), "x", Some("p"))
                .state,
            "unavailable"
        );
        assert!(gate.borrow().held);
        assert!(!room.finish(1, gate.borrow().serial));
        assert_eq!(room.resume("sid", Some(1), "legacy", None).state, "resumed");
        room.release("sid", Some(1), "legacy", "p");
        assert!(!gate.borrow().held);
        room.forget_peer("sid");
        assert_eq!(
            room.resume("sid", Some(1), "late", None).state,
            "unavailable"
        );
    }
    #[tokio::test]
    async fn orphaned_untagged_and_overlapping_controls_do_not_wake_a_new_hold() {
        let (room, _, gate, _guards) = fixture();
        assert_eq!(
            room.resume("sid", Some(1), "early", Some("orphan")).state,
            "unavailable"
        );
        // A genuinely arriving pause still silences the room. Replaying the
        // earlier rejected resume is not fresh owner consent to start audio.
        assert_eq!(
            room.pause("sid", Some(1), "orphan", Some("orphan"), 0, 1)
                .state,
            "paused"
        );
        assert_eq!(
            room.resume("sid", Some(1), "early", Some("orphan")).state,
            "unavailable"
        );
        assert!(gate.borrow().held);
        let r = room.resume("sid", Some(1), "manual1", Some("orphan"));
        assert_eq!(r.state, "resumed");
        room.release("sid", Some(1), "manual1", &r.pause_id);
        assert_eq!(
            room.pause("sid", Some(1), "B", Some("B"), 0, 1).state,
            "paused"
        );
        assert_eq!(
            room.pause("sid", Some(1), "A", Some("A"), 0, 1).state,
            "unavailable"
        );
        assert_eq!(
            room.resume("sid", Some(1), "legacy-late", None).state,
            "unavailable"
        );
        assert!(gate.borrow().held);
        assert_eq!(
            room.resume("sid", Some(1), "manual", Some("B")).state,
            "resumed"
        );
        room.release("sid", Some(1), "manual", "B");
        assert_eq!(
            room.pause("sid", Some(1), "A", Some("A"), 0, 1).state,
            "unavailable"
        );
        assert!(!gate.borrow().held);
    }
    #[tokio::test]
    async fn completed_last_sentence_has_no_replay_even_while_rtc_drains() {
        let (room, clock, gate, _guards) = fixture();
        clock.captured(300, 0, 0);
        clock.closed(300);
        assert_eq!(
            room.pause("sid", Some(1), "late", None, 2, 3).state,
            "unavailable"
        );
        assert!(!gate.borrow().held);
    }
    #[tokio::test]
    async fn stale_capture_retries_cannot_enqueue_after_a_pause_seek_or_cancel() {
        let (room, _, gate, _guards) = fixture();
        assert_eq!(room.submit(1, 0, || false), Some(false)); // first native capture failed
        room.pause("sid", Some(1), "p", Some("p"), 0, 1);
        assert_eq!(room.submit(1, 0, || true), None);
        room.release("sid", Some(1), "r", "p");
        assert_eq!(room.submit(1, 0, || true), None); // same turn, obsolete cursor
        let generation = gate.borrow().serial;
        assert_eq!(room.submit(1, generation, || true), Some(true));
        room.cancel(1);
        assert_eq!(room.submit(1, generation, || true), None);
    }
    #[tokio::test]
    async fn full_refusal_history_still_allows_the_matching_resume() {
        let (room, _, gate, _guards) = fixture();
        assert_eq!(
            room.pause("sid", Some(1), "p", Some("p"), 0, 1).state,
            "paused"
        );
        for i in 0..64 {
            assert_eq!(
                room.resume("sid", Some(1), &format!("bad-{i}"), None).state,
                "unavailable"
            );
        }
        assert_eq!(
            room.resume("sid", Some(1), "valid", Some("p")).state,
            "resumed"
        );
        room.release("sid", Some(1), "valid", "p");
        assert!(!gate.borrow().held);
    }
    #[tokio::test]
    async fn evicted_audio_and_missing_turn_cannot_claim_a_bookmark() {
        let (room, clock, gate, _guards) = fixture();
        clock.captured(260, 0, 111);
        assert_eq!(
            room.pause("sid", Some(1), "p", None, 0, 1).state,
            "unavailable"
        );
        assert_eq!(
            room.pause("sid", None, "p1", None, -1, 0).state,
            "unavailable"
        );
        assert!(!gate.borrow().held);
        assert!(room.finish(1, 0));
        assert_eq!(room.resume("sid", Some(1), "x", None).state, "unavailable");
    }
}
