//! 中文流式切句(行为对齐 StreamAdapter+blingfire min_sentence_len=6 的生产语义):
//! 句末标点触发 flush,但累计不足 min_len 先攒(防孤立短段打碎 TTS);流结束余量整段 flush。

const SENTENCE_ENDINGS: &[char] = &['。', '！', '？', '；', '!', '?', ';', '…', '~', '～', '\n'];
/// B17 首句短子句切：认全角逗号与全角冒号（半角逗号会切「1,000」，半角冒号会切「12:30」，顿号会切并列词，都不算；
/// 后跟空白字符的外语半角 `, ` / `: ` 与非缩写 `. ` 由单字符前瞻单独识别）。
const CLAUSE_ENDINGS: &[char] = &['，', '：'];

fn is_ascii_abbrev_before_dot(prefix_before_dot: &str) -> bool {
    let trimmed = prefix_before_dot.trim_end();
    if trimmed.is_empty() {
        return false;
    }
    let lower_tail = trimmed.to_ascii_lowercase();
    for dotted in ["e.g", "i.e"] {
        if lower_tail.ends_with(dotted) {
            let rest = &trimmed[..trimmed.len() - dotted.len()];
            if rest.is_empty()
                || rest.ends_with(|c: char| c.is_whitespace() || matches!(c, '(' | '"' | '\'' | '[' | '“' | '‘' | '（'))
            {
                return true;
            }
        }
    }
    let token_start = trimmed
        .rfind(|c: char| c.is_whitespace() || matches!(c, '(' | '"' | '\'' | '[' | '“' | '‘' | '（' | '.'))
        .map(|idx| idx + trimmed[idx..].chars().next().map_or(1, char::len_utf8))
        .unwrap_or(0);
    let token = &trimmed[token_start..];
    if token.len() == 1 && token.as_bytes()[0].is_ascii_uppercase() {
        return true;
    }
    if matches!(token, "Mr" | "Mrs" | "Ms" | "Dr" | "Prof" | "Sr" | "Jr" | "St") {
        return true;
    }
    matches!(
        token.to_ascii_lowercase().as_str(),
        "no" | "vs" | "etc" | "fig" | "vol" | "ch"
    )
}

pub struct Segmenter {
    min_len: usize,
    buf: String,
    /// B17（默认 0=关，POC env `TTS_FIRST_CLAUSE_MIN`）：**只对本轮第一段**放宽——累计 ≥ 该字数遇到逗号也切，
    /// 让首句 TTS 不必等到句末标点（…0274 房 24 字回复无句末标点，TTS 等了整段 LLM 流 278 ms）。
    /// 第一段切出后恢复只认句末标点，后续段落韵律不变。
    first_clause_min: usize,
    flushed_any: bool,
    clause_split_chars: Option<usize>,
}

impl Segmenter {
    pub fn new(min_len: usize) -> Self {
        Self { min_len, buf: String::new(), first_clause_min: 0, flushed_any: false, clause_split_chars: None }
    }

    /// 首段逗号切阈值（0 = 关）。
    pub fn with_first_clause_min(mut self, n: usize) -> Self {
        self.first_clause_min = n;
        self
    }

    /// 本轮第一段是否由逗号切出（一次性取走，供日志打点）。
    pub fn take_clause_split(&mut self) -> Option<usize> {
        self.clause_split_chars.take()
    }

    /// 喂一段 LLM delta,返回攒出的完整句(可能 0..n 句)。
    pub fn feed(&mut self, delta: &str) -> Vec<String> {
        let mut out = Vec::new();
        for ch in delta.chars() {
            if ch != '\n' && ch.is_whitespace() {
                let buf_chars = self.buf.chars().count();
                let ascii_dot_end = self.buf.ends_with('.')
                    && buf_chars >= self.min_len
                    && !is_ascii_abbrev_before_dot(&self.buf[..self.buf.len() - 1]);
                let ascii_clause_end = !self.flushed_any
                    && self.first_clause_min > 0
                    && (self.buf.ends_with(',') || self.buf.ends_with(':'))
                    && buf_chars >= self.first_clause_min;
                if ascii_dot_end || ascii_clause_end {
                    let s = std::mem::take(&mut self.buf);
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        if !self.flushed_any && ascii_clause_end && !ascii_dot_end {
                            self.clause_split_chars = Some(trimmed.chars().count());
                        }
                        self.flushed_any = true;
                        out.push(trimmed.to_string());
                    }
                    continue;
                }
                if self.buf.is_empty() {
                    continue;
                }
            }
            self.buf.push(ch);
            let n = self.buf.chars().count();
            let sentence_end = SENTENCE_ENDINGS.contains(&ch) && n >= self.min_len;
            let clause_boundary = CLAUSE_ENDINGS.contains(&ch)
                || (ch == '—' && self.buf.ends_with("——"));
            let clause_end = !self.flushed_any
                && self.first_clause_min > 0
                && clause_boundary
                && n >= self.first_clause_min;
            if sentence_end || clause_end {
                let s = std::mem::take(&mut self.buf);
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    if !self.flushed_any && clause_end && !sentence_end {
                        self.clause_split_chars = Some(trimmed.chars().count());
                    }
                    self.flushed_any = true;
                    out.push(trimmed.to_string());
                }
            }
        }
        out
    }

    /// 流结束:余量整段吐出。
    pub fn flush(&mut self) -> Option<String> {
        let s = std::mem::take(&mut self.buf);
        let t = s.trim();
        if t.is_empty() { None } else { Some(t.to_string()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_first_sentence_flushes_at_min_len() {
        let mut seg = Segmenter::new(6);
        // "好的。"只有 3 字,不 flush;续到"没问题哦!"累计过 6 才切
        assert!(seg.feed("好的。").is_empty());
        let out = seg.feed("没问题哦！");
        assert_eq!(out, vec!["好的。没问题哦！"]);
    }

    #[test]
    fn multi_sentence_delta_splits() {
        let mut seg = Segmenter::new(6);
        let out = seg.feed("今天天气很好。我们出去玩吧！还没说完");
        assert_eq!(out, vec!["今天天气很好。", "我们出去玩吧！"]);
        assert_eq!(seg.flush(), Some("还没说完".to_string()));
    }

    #[test]
    fn flush_empty_returns_none() {
        let mut seg = Segmenter::new(6);
        seg.feed("完整一句话了吗？");
        assert_eq!(seg.flush(), None);
    }

    /// B17：默认关（阈值 0）→ 逗号从不切，…0274 型 24 字无句末标点回复到流结束才整段吐出（旧行为不变）。
    #[test]
    fn b17_default_off_comma_never_splits() {
        let mut seg = Segmenter::new(6);
        assert!(seg.feed("你好呀，测试成功啦，我已经准备好陪你聊天玩耍啦").is_empty());
        assert_eq!(seg.flush(), Some("你好呀，测试成功啦，我已经准备好陪你聊天玩耍啦".to_string()));
        assert_eq!(seg.take_clause_split(), None);
    }

    /// B17：阈值 4 → 首段「你好呀，」在逗号处切出（4 字），之后只认句末标点，第二个逗号不再切。
    #[test]
    fn b17_first_clause_splits_once_then_sentence_only() {
        let mut seg = Segmenter::new(6).with_first_clause_min(4);
        let out = seg.feed("你好呀，测试成功啦，我已经准备好陪你聊天玩耍啦");
        assert_eq!(out, vec!["你好呀，"]);
        assert_eq!(seg.take_clause_split(), Some(4));
        assert_eq!(seg.take_clause_split(), None, "一次性取走");
        assert_eq!(seg.flush(), Some("测试成功啦，我已经准备好陪你聊天玩耍啦".to_string()));
    }

    /// B17：首段不足阈值的逗号不切（「嗯，」2 字），攒到句末标点按老规则切；且这次不算逗号切。
    #[test]
    fn b17_short_clause_below_threshold_waits_for_sentence_end() {
        let mut seg = Segmenter::new(6).with_first_clause_min(4);
        let out = seg.feed("嗯，好的没问题。后面还有话，再说。");
        assert_eq!(out, vec!["嗯，好的没问题。", "后面还有话，再说。"]);
        assert_eq!(seg.take_clause_split(), None);
    }

    /// B17：首段本来就以句末标点结束（…0276 型「你想测试什么内容呢？」）→ 行为与旧规则完全一致。
    #[test]
    fn b17_sentence_end_first_unchanged() {
        let mut seg = Segmenter::new(6).with_first_clause_min(4);
        let out = seg.feed("你想测试什么内容呢？可以跟我说说具体的想法哦。");
        assert_eq!(out, vec!["你想测试什么内容呢？", "可以跟我说说具体的想法哦。"]);
        assert_eq!(seg.take_clause_split(), None);
    }

    /// B17：半角逗号/顿号不算子句边界（「1,000」「苹果、香蕉」不被切）。
    #[test]
    fn b17_ascii_comma_and_enumeration_comma_do_not_split() {
        let mut seg = Segmenter::new(6).with_first_clause_min(4);
        assert!(seg.feed("大概有1,000个苹果、香蕉和橘子").is_empty());
        assert_eq!(seg.take_clause_split(), None);
    }

    #[test]
    fn b17_fullwidth_colon_splits_first_clause_while_ascii_time_colon_does_not() {
        let mut seg = Segmenter::new(6).with_first_clause_min(5);
        assert!(seg.feed("12:30").is_empty());
        assert_eq!(seg.take_clause_split(), None);

        let mut seg2 = Segmenter::new(6).with_first_clause_min(5);
        let out = seg2.feed("简单来说呢：这件事可以先试第一步");
        assert_eq!(out, vec!["简单来说呢："]);
        assert_eq!(seg2.take_clause_split(), Some(6));
        assert_eq!(seg2.flush(), Some("这件事可以先试第一步".to_string()));

        let mut seg3 = Segmenter::new(6).with_first_clause_min(4);
        assert!(seg3.feed("讲一个方舟上的小故事—").is_empty());
        let out3 = seg3.feed("—桂花星球的迷路灯笼。");
        assert_eq!(out3, vec!["讲一个方舟上的小故事——", "桂花星球的迷路灯笼。"]);
        assert_eq!(seg3.take_clause_split(), Some(12));
    }

    #[test]
    fn ascii_foreign_clauses_and_sentences_split_across_chunks_without_breaking_decimals_or_abbrevs() {
        // 1) 法语整段跨 chunk 流式切句: 首句在 ", " 处即刻早切,后续在 ". " 处按句切分
        let mut seg = Segmenter::new(6).with_first_clause_min(3);
        assert!(seg.feed("D'accord,").is_empty(), "must wait 1 lookahead char after ASCII comma");
        assert_eq!(seg.feed(" Chuan Ge."), vec!["D'accord,"]);
        assert_eq!(seg.take_clause_split(), Some(9));
        assert_eq!(
            seg.feed(" On parle en français, alors. Comment ça va aujourd'hui ?"),
            vec!["Chuan Ge.", "On parle en français, alors.", "Comment ça va aujourd'hui ?"]
        );
        assert_eq!(seg.flush(), None);

        // 2) 小数、千分位、时间、域名、常见缩写跨 chunk 绝不误切
        for chunks in [
            vec!["3.", "5 degrees and 1,", "000 items at 12:", "30"],
            vec!["Take bus No.", " 1 to Paris with Dr.", " Smith"],
            vec!["Visit example.", "com for e.g.", " details"],
        ] {
            let mut s = Segmenter::new(6).with_first_clause_min(3);
            let mut mid = Vec::new();
            for c in &chunks {
                mid.extend(s.feed(c));
            }
            assert!(mid.is_empty(), "must not mis-split {chunks:?}, got {mid:?}");
            assert!(s.flush().is_some());
        }
    }
}
