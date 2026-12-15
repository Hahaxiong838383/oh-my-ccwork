//! Private Worker stdout is retained by Docker. Its diagnostic stream contains
//! numeric operational measurements and source locations, never arbitrary event or span text.
use std::fmt;
use tracing::{Event, Subscriber, field::{Field, Visit}};
use tracing_subscriber::{
    fmt::{FmtContext, format::{FormatEvent, FormatFields, Writer}, time::{FormatTime, SystemTime}},
    registry::LookupSpan,
};

pub struct Diagnostic;

struct Measurements<'a, 'w> {
    writer: &'a mut Writer<'w>,
    worker_event: bool,
    result: fmt::Result,
}

impl Measurements<'_, '_> {
    fn number(&mut self, field: &Field, value: impl fmt::Display) {
        if matches!(field.name(), "elapsed_ms" | "prewarm_wait_ms" | "provider_ttfb_ms" |
            "first_pcm_ms" | "llm_first_ms" | "turn_id" | "reply_chars" | "played_samples" |
            "failures_before" | "jobs" | "capacity" | "frames" | "samples" |
            "lead_ms" | "sil_ms" | "quiet_ms" | "mean_amp" | "refresh_count" |
            "eou_ms" | "stt_ms" | "ttft_ms" | "ttfb_ms" | "dns_ms" | "tcp_ms" | "connect_ms" |
            "body_ready_since_turn_ms" | "warmed" | "total" | "cached_hit")
        {
            self.result = self.result.and_then(|()| write!(self.writer, " {}={value}", field.name()));
        }
    }

    fn room(&mut self, value: &str) {
        if crate::personal::is_room(value) {
            self.result = self.result.and_then(|()| write!(self.writer, " room={value}"));
        }
    }
}

impl Visit for Measurements<'_, '_> {
    fn record_u64(&mut self, field: &Field, value: u64) { self.number(field, value); }
    fn record_i64(&mut self, field: &Field, value: i64) { self.number(field, value); }
    fn record_bool(&mut self, field: &Field, value: bool) {
        if matches!(field.name(), "finished" | "registered" | "used_warm" | "skipped" | "replaced_stale" | "refreshed") {
            self.result = self.result.and_then(|()| write!(self.writer, " {}={value}", field.name()));
        }
    }
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "room" { self.room(value); }
    }
    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        match field.name() {
            "room" => self.room(&format!("{value:?}")),
            "message" if self.worker_event && format!("{value:?}") == "registered worker" => {
                self.result = self.result.and_then(|()| self.writer.write_str(" registered worker"));
            }
            _ => {}
        }
    }
}

impl<S, N> FormatEvent<S, N> for Diagnostic
where
    S: Subscriber + for<'a> LookupSpan<'a>,
    N: for<'a> FormatFields<'a> + 'static,
{
    fn format_event(&self, _: &FmtContext<'_, S, N>, mut writer: Writer<'_>, event: &Event<'_>) -> fmt::Result {
        let meta = event.metadata();
        SystemTime.format_time(&mut writer)?;
        write!(writer, " {} {}:{}", meta.level(), meta.target(), meta.line().unwrap_or(0))?;
        let mut visitor = Measurements {
            writer: &mut writer, worker_event: meta.target() == "voice_rust_worker::worker", result: Ok(()),
        };
        event.record(&mut visitor);
        visitor.result?;
        writeln!(writer)
    }
}

#[cfg(test)]
mod tests {
    use std::{io, sync::{Arc, Mutex}};

    #[derive(Clone, Default)]
    struct Output(Arc<Mutex<Vec<u8>>>);
    impl io::Write for Output {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }

    #[test]
    fn private_log_keeps_measurements_and_omits_messages_spans_and_untyped_fields() {
        let output = Output::default();
        let capture = output.clone();
        let subscriber = tracing_subscriber::fmt().with_writer(move || capture.clone())
            .event_format(super::Diagnostic).finish();
        tracing::subscriber::with_default(subscriber, || {
            let private = "unique-private-canary";
            let _span = tracing::info_span!("operation", question = private).entered();
            tracing::info!(target:"voice_rust_worker::worker", worker_id = private, "registered worker");
            tracing::info!(room = %"pv-0123456789abcdef0123456789abcdef", first_pcm_ms = 343u64,
                reply = private, code = 7654321u64, "ASR final {private}");
            tracing::warn!(room = %private, elapsed_ms = %private, error = ?private, "upstream {private}");
        });
        let text = String::from_utf8(output.0.lock().unwrap().clone()).unwrap();
        assert_eq!(text.lines().count(), 3);
        assert!(text.contains("registered worker") && text.contains("first_pcm_ms=343"));
        assert!(text.contains("room=pv-0123456789abcdef0123456789abcdef"));
        assert!(!text.contains("unique-private-canary") && !text.contains("7654321") && !text.contains("ASR final"));
    }
}
