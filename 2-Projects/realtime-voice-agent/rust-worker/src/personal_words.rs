//! The owner publishes a small file beside the personal provider catalog.
//! A room reads one immutable configuration when its private pipeline is built.
use crate::{backchannel::BackchannelCfg, pipeline::PipelineConfig, textproc::normalize_utterance};
use serde::Deserialize;
use std::{
    collections::BTreeMap,
    fs, io,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Default, Deserialize)]
pub struct WordSnapshot {
    pub revision: u64,
    #[serde(default)]
    words: BTreeMap<String, Vec<String>>,
}

impl WordSnapshot {
    pub fn read(path: &Path) -> io::Result<Self> {
        let file = match fs::File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(e),
        };
        if file.metadata()?.len() > 512 * 1024 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        #[derive(Deserialize)]
        struct Published {
            current: WordSnapshot,
        }
        let current = serde_json::from_reader::<_, Published>(file)?.current;
        Ok(current)
    }

    pub fn recognition(&self) -> Vec<String> {
        let mut seen = std::collections::HashSet::new();
        ["asr", "device_asr"]
            .iter()
            .filter_map(|k| self.words.get(*k))
            .flatten()
            .filter(|w| seen.insert(w.as_str()))
            .cloned()
            .collect()
    }

    fn spelling_context(&self) -> Option<String> {
        let mut names = String::new();
        // Voice-confirmed additions are appended to the published list.
        for word in self.words.get("asr")?.iter().rev() {
            let word = word.trim();
            let separator = if names.is_empty() { "" } else { "、" };
            if word.is_empty() || names.len() + separator.len() + word.len() > 384 {
                continue;
            }
            names.push_str(separator);
            names.push_str(word);
        }
        (!names.is_empty()).then(|| format!("私人语音助手。用户确认的常用专名写法：{names}。"))
    }

    pub fn configure_asr(&self, cfg: &mut crate::stt_volc::SttConfig, room: &str, status: Option<&Path>) {
        cfg.hotwords.extend(self.recognition());
        if matches!(cfg.personal_route, crate::stt_volc::PersonalAsrRoute::Online) {
            if cfg.nonstream {
                cfg.spelling_context = self.spelling_context();
            }
            cfg.word_receipt = status.map(|path| InitReceipt {
                file: path.with_file_name("asr-words-receipt.json"),
                revision: self.revision,
                room: room.to_owned(),
            });
        }
    }

    pub fn apply_controls(&self, config: &mut PipelineConfig) {
        if let Some(words) = self.words.get("interrupt") {
            config
                .hotwords
                .extend(words.iter().map(|w| normalize_utterance(w)));
        }
        if let Some(words) = self.words.get("exit") {
            config
                .exit_hotwords
                .extend(words.iter().map(|w| normalize_utterance(w)));
        }
        if let Some(words) = self.words.get("backchannel") {
            config.backchannel.words =
                BackchannelCfg::from_values(Some(&words.join(",")), None, None).words;
        }
    }
}

#[derive(Clone)]
pub struct InitReceipt {
    file: std::path::PathBuf,
    revision: u64,
    room: String,
}

impl InitReceipt {
    pub fn sent(&self, request_id: &str, payload: &serde_json::Value) {
        // Copy only the words actually serialized to the provider, including an empty corpus.
        #[derive(Deserialize)]
        struct Word { word: String }
        #[derive(Deserialize)]
        struct Context { hotwords: Vec<Word> }
        let words: Vec<String> = match payload.pointer("/request/corpus/context") {
            None => vec![],
            Some(value) => match value.as_str().and_then(|text|serde_json::from_str::<Context>(text).ok()) {
                Some(list) => list.hotwords.into_iter().map(|entry|entry.word).collect(),
                None => return,
            }
        };
        let at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let value = serde_json::json!({"room":self.room,"revision":self.revision,"request":request_id,"at":at,"words":words});
        let file = self.file.clone();
        tokio::task::spawn_blocking(move || {
            let temp=file.with_extension(format!("{}.tmp",uuid::Uuid::new_v4()));
            if fs::write(&temp,value.to_string()).and_then(|_|fs::rename(&temp,&file)).is_err() {
                let _=fs::remove_file(temp);
                tracing::warn!("private ASR initialization receipt unavailable");
            }
        });
    }
}

pub fn receipt(room: &str, revision: Option<u64>, cloud_asr: bool, config: &PipelineConfig, recognition: &[String]) -> io::Result<()> {
    let Some(status) = std::env::var_os("PERSONAL_STATUS_FILE") else {
        return Ok(());
    };
    let path = Path::new(&status).with_file_name("words-receipt.json");
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let sorted = |words: &std::collections::HashSet<String>| {
        let mut values: Vec<_> = words.iter().cloned().collect();
        values.sort();
        values
    };
    let value = serde_json::json!({
        "at":at,"revision":revision,"cloudAsr":cloud_asr,"room":room,
        "effective":{"interrupt":sorted(&config.hotwords),"exit":sorted(&config.exit_hotwords),
            "backchannel":sorted(&config.backchannel.words),"recognition":recognition},
        "builtInStop":sorted(&crate::personal::stop_words()),
        "environmentBackchannel":sorted(&BackchannelCfg::from_env().words),
    });
    let result = fs::write(&tmp, value.to_string()).and_then(|_| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn new_room_keeps_builtins_and_deduplicates_asr() {
        let s: WordSnapshot = serde_json::from_str(r#"{"revision":3,"words":{"interrupt":["让我说"],"exit":["歇一会"],"asr":["飞牛"],"device_asr":["飞牛","青枫"],"backchannel":["嗯","停"]}}"#).unwrap();
        assert_eq!(s.recognition(), ["飞牛", "青枫"]);
        let mut cfg = PipelineConfig::from_env();
        cfg.hotwords = crate::personal::stop_words();
        cfg.exit_hotwords = cfg.hotwords.clone();
        s.apply_controls(&mut cfg);
        assert!(cfg.hotwords.contains("让我说") && cfg.hotwords.contains("停"));
        assert!(cfg.exit_hotwords.contains("歇一会") && !cfg.exit_hotwords.contains("让我说"));
        assert!(cfg.backchannel.words.contains("嗯") && !cfg.backchannel.words.contains("停"));
    }
}
