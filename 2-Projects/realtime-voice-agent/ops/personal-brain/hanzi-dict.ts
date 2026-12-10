/**
 * Scenario 01: Sourced Chinese character (Hanzi) orthography, pronunciation,
 * polyphone disambiguation, and homophone clarification.
 *
 * All factual claims (radical, structure, components, pinyin, stroke order)
 * come strictly from structured dictionary lookups with provenance and
 * per-field verification tracking. Missing fields are never fabricated.
 */

export type HanziField = 'radical' | 'structure' | 'components' | 'pinyin' | 'strokes' | 'definition';

export type HanziSource = {
  title: string;
  url: string;
  date: string | null;
};

export type HanziPinyinSense = {
  pinyin: string;
  words?: string[];
  meaning?: string;
};

export type HanziEntry = {
  char: string;
  standard: string;
  source: HanziSource;
  fieldSources?:Partial<Record<HanziField,HanziSource>>;
  verifiedFields: HanziField[];
  radical?: string;
  radicalName?: string;
  structure?: string;
  components?: string[];
  componentText?: string;
  pinyins?: HanziPinyinSense[];
  strokes?: string[];
  strokeCount?: number;
};

export type WordPronunciation = {
  word: string;
  char: string;
  pinyin: string;
  meaning?: string;
  source: HanziSource;
  standard: string;
};

export type HanziLookupRequest = {
  char: string;
  words: string[];
  requiredFields: HanziField[];
  forceRefresh?: boolean;
};

export type HanziProvider = {
  lookupChar(char: string, signal: AbortSignal, requiredFields?: readonly HanziField[]): Promise<HanziEntry | null>;
  lookupWord?(word: string, char: string, signal: AbortSignal): Promise<WordPronunciation | null>;
};

export type HanziQuery =
  | {
      kind: 'char';
      char: string;
      words: string[];
      asked: 'writing' | 'radical' | 'components' | 'pinyin' | 'strokes';
      requiredFields: HanziField[];
      raw: string;
    }
  | {
      kind: 'homophone';
      syllable: string;
      raw: string;
    };

export type HanziAnswer = {
  text: string;
  display?: string;
  char?: string;
  words?: string[];
  asked?: 'writing' | 'radical' | 'components' | 'pinyin' | 'strokes' | 'homophone';
  entry?: HanziEntry;
  verifiedFields: HanziField[];
  missingFields: HanziField[];
  sources: HanziSource[];
  cacheHit: boolean;
  providerCalls: number;
};

const FIELD_LABELS: Record<HanziField, string> = {
  radical: '部首',
  structure: '结构',
  components: '部件',
  pinyin: '读音',
  strokes: '笔顺',
  definition: '释义',
};

const RADICAL_NAMES: Readonly<Record<string, string>> = Object.freeze({
  '氵': '三点水', '水': '水部', '扌': '提手旁', '手': '手部', '土': '提土旁',
  '木': '木字旁', '亻': '单人旁', '人': '人字头', '彳': '双人旁', '口': '口字旁',
  '讠': '言字旁', '言': '言字旁', '饣': '食字旁', '食': '食字旁', '钅': '金字旁',
  '金': '金字旁', '火': '火字旁', '灬': '四点底', '心': '心字底', '忄': '竖心旁',
  '艹': '草字头', '艸': '草字头', '宀': '宝盖头', '广': '广字旁', '疒': '病字旁',
  '辶': '走之底', '辵': '走之底', '阝': '双耳旁', '阜': '左耳旁', '邑': '右耳旁',
  '女': '女字旁', '日': '日字旁', '月': '月字旁', '目': '目字旁', '禾': '禾木旁',
  '竹': '竹字头', '⺮': '竹字头', '米': '米字旁', '纟': '绞丝旁', '糸': '绞丝旁',
  '虫': '虫字旁', '贝': '贝字旁', '貝': '贝字旁', '足': '足字旁', '车': '车字旁',
  '車': '车字旁', '走': '走字旁', '雨': '雨字头', '门': '门字框', '門': '门字框',
  '囗': '国字框', '匚': '三框儿', '厂': '厂字旁', '尸': '尸字头', '石': '石字旁',
  '礻': '示字旁', '示': '示字旁', '衤': '衣字旁', '衣': '衣字旁', '王': '王字旁',
  '玉': '王字旁', '田': '田字旁', '白': '白字旁', '立': '立字旁', '耳': '耳字旁',
  '舌': '舌字旁', '舟': '舟字旁', '山': '山字旁', '马': '马字旁', '馬': '马字旁',
  '鸟': '鸟字旁', '鳥': '鸟字旁', '鱼': '鱼字旁', '魚': '鱼字旁', '犭': '反犬旁',
  '犬': '反犬旁', '攵': '反文旁', '攴': '反文旁', '欠': '欠字旁', '页': '页字旁',
  '頁': '页字旁', '风': '风字旁', '風': '风字旁', '行': '行部', '刀': '刀字旁',
  '刂': '立刀旁', '力': '力字旁', '又': '又字旁', '寸': '寸字旁', '小': '小字头',
  '工': '工字旁', '巾': '巾字旁', '弓': '弓字旁', '彡': '三撇旁', '戈': '戈字旁',
  '户': '户字头', '斤': '斤字旁', '方': '方字旁', '欠部': '欠字旁', '歹': '歹字旁',
  '气': '气字头', '牛': '牛字旁', '牜': '牛字旁', '穴': '穴宝盖', '皿': '皿字底',
  '矢': '矢字旁', '酉': '酉字旁', '里': '里字旁', '革': '革字旁', '骨': '骨字旁',
  '鬼': '鬼字旁', '鹿': '鹿字旁', '黑': '黑字旁',
});

export function radicalSpokenName(radical: string | undefined, explicitName?: string): string | undefined {
  if (explicitName?.trim()) return explicitName.trim();
  if (!radical?.trim()) return undefined;
  const r = radical.trim();
  return RADICAL_NAMES[r] ?? `${r}部`;
}

const CJK_CHAR = /^[\u4e00-\u9fff\u3400-\u4dbf]$/u;
const NEGATION_GUARD = /(?:不要|别|不用|不必)(?:查|搜|问|管)|如果(?:他说|她说|有人说)/u;
const LEAD_NOISE = /^(?:(?:小可|请问|麻烦你?|请你?|帮我|给我|你|那|那么|还有|再问一下|再查一下|问一下|查一下|查查|告诉我|我想问|我想知道|我说的是|我问的是|换查|改查)[\s，,、:：]*)+/u;
const TRAIL_NOISE = /[\s？?。！!，,、]+$/u;

const ORD_MAP: Record<string, number> = {
  '1': 0, '一': 0, '头': 0, '首': 0,
  '2': 1, '二': 1, '两': 1,
  '3': 2, '三': 2,
  '4': 3, '四': 3,
  '5': 4, '五': 4,
  '6': 5, '六': 5,
};

function detectAsked(tail: string): { asked: 'writing' | 'radical' | 'components' | 'pinyin' | 'strokes'; requiredFields: HanziField[] } | undefined {
  if (/笔顺|笔画顺序|怎么一笔一笔|先写哪一笔|哪一笔先写/u.test(tail)) {
    return { asked: 'strokes', requiredFields: ['strokes'] };
  }
  if (/部首|偏旁|什么旁|啥旁/u.test(tail)) {
    return { asked: 'radical', requiredFields: ['radical'] };
  }
  if (/怎么拆|什么结构|字形结构|哪几个部件|由什么组成|拆字/u.test(tail)) {
    return { asked: 'components', requiredFields: ['components', 'structure'] };
  }
  if (/怎么读|怎么念|读什么|念什么|读音|拼音|发音/u.test(tail)) {
    return { asked: 'pinyin', requiredFields: ['pinyin'] };
  }
  if (/怎么写|咋写|如何写|字形|长什么样/u.test(tail)) {
    return { asked: 'writing', requiredFields: ['radical', 'components'] };
  }
  return undefined;
}

function cleanWord(raw: string): string {
  return raw.replace(/^[\s“”‘’「」『』"'《》]+|[\s“”‘’「」『』"'《》]+$/gu, '').trim();
}

function splitContextWords(raw: string): string[] {
  return raw
    .split(/[、,，/]|和|与|跟|以及|还有/u)
    .map(cleanWord)
    .filter((w) => /^[\u4e00-\u9fff]{2,8}$/u.test(w));
}

/**
 * Parse a user utterance into a structured Hanzi dictionary query.
 * Deliberately rejects writing-composition questions like "这份申请怎么写".
 */
export function parseHanziQuery(
  rawText: string,
  prior?: { char?: string; asked?: 'writing' | 'radical' | 'components' | 'pinyin' | 'strokes' },
): HanziQuery | undefined {
  const raw = rawText.trim();
  if (!raw || raw.length > 160 || NEGATION_GUARD.test(raw)) return undefined;
  const cleaned = raw.normalize('NFKC').replace(LEAD_NOISE, '').replace(TRAIL_NOISE, '').trim();
  if (!cleaned) return undefined;

  // 1. Bare homophone syllable without context word: "tiān 怎么写", "读 tian 的字怎么写"
  const homo =
    /^(?:那个)?(?:读作?|念作?|发音(?:是|为)?|拼音(?:是|为)?)?[\s“"‘']?([a-zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]{1,7}[1-5]?)[\s”"’']?(?:的(?:那个)?字)?(?:怎么写|咋写|是哪个字|怎么组词)?$/iu.exec(
      cleaned,
    );
  if (homo && /(?:怎么写|咋写|是哪个字|读作?|念作?|发音|拼音|的字)/u.test(cleaned)) {
    return { kind: 'homophone', syllable: homo[1], raw };
  }

  // 2. Follow-up field query on the room's active character: "笔顺呢", "它的笔顺是什么", "部首呢", "怎么读呢"
  if (prior?.char && CJK_CHAR.test(prior.char)) {
    const bareField = /^(?:它|这个字|那个字|该字)?(?:的)?(笔顺|笔画顺序|部首|偏旁|结构|部件|怎么拆|读音|拼音|怎么读|怎么念|怎么写)(?:是什么|呢|呀|啊|吗)?$/u.exec(
      cleaned,
    );
    if (bareField) {
      const info = detectAsked(bareField[1]);
      if (info) {
        return { kind: 'char', char: prior.char, words: [], asked: info.asked, requiredFields: info.requiredFields, raw };
      }
    }
  }

  // 3a. Paired clauses first so "重量的重和重复的重怎么读" does not truncate at the first "的":
  const paired =
    /^([\u4e00-\u9fff]{2,8})的([\u4e00-\u9fff])[、,，和与跟]([\u4e00-\u9fff]{2,8})的([\u4e00-\u9fff])(?:分别|各自|都)?(.*)$/u.exec(
      cleaned,
    );
  if (paired && paired[2] === paired[4] && paired[1].includes(paired[2]) && paired[3].includes(paired[4])) {
    const info = detectAsked(paired[5]) ?? { asked: 'pinyin' as const, requiredFields: ['pinyin'] as HanziField[] };
    return { kind: 'char', char: paired[2], words: [paired[1], paired[3]], asked: info.asked, requiredFields: info.requiredFields, raw };
  }

  // 3b. Multi-word polyphone or word-anchored char:
  //    "银行、行走的行分别怎么读" / "银行和行走的行怎么读" / "添加的添怎么写" / "填空的填什么部首"
  const wordChar =
    /^(.{2,30}?)(?:里面?|中)?的[\s“"「『]?([\u4e00-\u9fff])[\s”"」』]?(?:字)?(?:这个字)?(?:分别|各自|都)?(?:的)?(.*)$/u.exec(
      cleaned,
    );
  if (wordChar) {
    const words = splitContextWords(wordChar[1]);
    const ch = wordChar[2];
    const tail = wordChar[3].trim();
    if (words.length > 0 && words.some((w) => w.includes(ch))) {
      const info = detectAsked(tail) ?? (prior?.char && !tail ? { asked: prior.asked ?? 'writing', requiredFields: (prior.asked === 'pinyin' ? ['pinyin'] : prior.asked === 'strokes' ? ['strokes'] : ['radical', 'components']) as HanziField[] } : undefined);
      if (info) {
        return { kind: 'char', char: ch, words, asked: info.asked, requiredFields: info.requiredFields, raw };
      }
    }
  }

  // 4. Ordinal character inside a word: "添加的第一个字怎么写" / "添加最后一个字什么部首"
  const ord =
    /^([\u4e00-\u9fff]{2,8})(?:的)?(?:第([1-6一二三四五六头首两])个字|(最后)一个字)(?:的)?(.*)$/u.exec(cleaned);
  if (ord) {
    const word = ord[1];
    const chars = Array.from(word);
    const idx = ord[3] ? chars.length - 1 : ORD_MAP[ord[2]];
    const info = detectAsked(ord[4]);
    if (idx !== undefined && idx >= 0 && idx < chars.length && info) {
      return { kind: 'char', char: chars[idx], words: [word], asked: info.asked, requiredFields: info.requiredFields, raw };
    }
  }

  // 5. Bare single character with explicit hanzi question: "「添」怎么写", "添字怎么写", "添的笔顺是什么", "添什么部首", "添是什么部首"
  const single =
    /^(?:[“"「『]([\u4e00-\u9fff])[”"」』]|([\u4e00-\u9fff])字?|([\u4e00-\u9fff]))(?:这个字)?(?:的)?(怎么写|咋写|如何写|笔顺.*|笔画顺序.*|(?:是)?什么部首|(?:是)?什么偏旁|部首是什么|偏旁是什么|怎么拆|(?:是)?什么结构|字形.*|怎么读|怎么念|读什么音?|拼音是什么|读音是什么)$/u.exec(
      cleaned,
    );
  if (single) {
    const ch = single[1] ?? single[2] ?? single[3];
    const info = detectAsked(single[4]);
    if (ch && CJK_CHAR.test(ch) && info) {
      return { kind: 'char', char: ch, words: [], asked: info.asked, requiredFields: info.requiredFields, raw };
    }
  }

  // 6. Replacement / continuation form with active hanzi topic: "填空的填" / "不是添，是填空的填"
  if (prior?.char) {
    const replaceWordChar =
      /^(?:不是[\u4e00-\u9fff][，,、\s]*(?:是)?)?([\u4e00-\u9fff]{2,8})的([\u4e00-\u9fff])(?:字|呢|吧|啊)?$/u.exec(cleaned);
    if (replaceWordChar && replaceWordChar[1].includes(replaceWordChar[2])) {
      const asked = prior.asked ?? 'writing';
      const requiredFields: HanziField[] =
        asked === 'pinyin' ? ['pinyin'] : asked === 'strokes' ? ['strokes'] : asked === 'radical' ? ['radical'] : ['radical', 'components'];
      return { kind: 'char', char: replaceWordChar[2], words: [replaceWordChar[1]], asked, requiredFields, raw };
    }
  }

  return undefined;
}

function validPublicUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password || url.href.length > 2048) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

async function readBoundedText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`hanzi_http_${response.status}`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error('hanzi_body_limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

const IDS_STRUCTURES: Readonly<Record<string, { structure: string; arity: number }>> = Object.freeze({
  '⿰': { structure: '左右结构', arity: 2 },
  '⿱': { structure: '上下结构', arity: 2 },
  '⿲': { structure: '左中右结构', arity: 3 },
  '⿳': { structure: '上中下结构', arity: 3 },
  '⿴': { structure: '全包围结构', arity: 2 },
  '⿵': { structure: '上三包围结构', arity: 2 },
  '⿶': { structure: '下三包围结构', arity: 2 },
  '⿷': { structure: '左三包围结构', arity: 2 },
  '⿸': { structure: '左上包围结构', arity: 2 },
  '⿹': { structure: '右上包围结构', arity: 2 },
  '⿺': { structure: '左下包围结构', arity: 2 },
  '⿻': { structure: '镶嵌结构', arity: 2 },
});

export function parseIdsSequence(ids: string): { structure: string; components: string[]; componentText: string } | undefined {
  const chars = Array.from(ids.trim());
  if (chars.length < 3) return undefined;
  const spec = IDS_STRUCTURES[chars[0]];
  if (!spec) return undefined;
  // Take top-level operands; nested IDS stays grouped as its sub-expression if present.
  const parts: string[] = [];
  let i = 1;
  function readNode(): string | undefined {
    if (i >= chars.length) return undefined;
    const ch = chars[i++];
    const nested = IDS_STRUCTURES[ch];
    if (!nested) return ch;
    let acc = ch;
    for (let k = 0; k < nested.arity; k++) {
      const sub = readNode();
      if (!sub) return undefined;
      acc += sub;
    }
    return acc;
  }
  for (let k = 0; k < spec.arity; k++) {
    const node = readNode();
    if (!node) return undefined;
    parts.push(node);
  }
  // Only expose clean leaf components when all top-level parts are single glyphs.
  if (parts.some((p) => Array.from(p).length !== 1)) return undefined;
  return { structure: spec.structure, components: parts, componentText: parts.join('＋') };
}

const stripHtml = (s: string) =>
  s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

/** Parse public 汉典 HTML page conservatively; only populate verified fields. */
export function parseZdicHtml(char: string, html: string, url: string): HanziEntry | null {
  if (!html || !html.includes(char)) return null;
  const verified = new Set<HanziField>();
  const entry: HanziEntry = {
    char,
    standard: '通用规范汉字 / 汉典',
    source: { title: `汉典 · 「${char}」`, url, date: null },
    verifiedFields: [],
  };

  const title=/<title>([^<]*)<\/title>/iu.exec(html)?.[1];
  if(title && title.trim()!==char && !title.trim().startsWith(char+' ')) return null;
  const radMatch = /部首<\/span>\s*<a[^>]*class="meta-radical"[^>]*>([^<]{1,4})<\/a>/u.exec(html)
    ?? /部首<\/span>\s*<[^>]*>\s*<a[^>]*>([^<]{1,4})<\/a>/u.exec(html)
    ?? /部首[：:\s]*<[^>]*>([^<]{1,4})</u.exec(html);
  if (radMatch) {
    const rad = stripHtml(radMatch[1]);
    if (rad && Array.from(rad).length <= 2) {
      entry.radical = rad;
      entry.radicalName = radicalSpokenName(rad);
      verified.add('radical');
    }
  }

  const structMatch = /(?:字形)?结构<\/span>\s*<[^>]*>([^<]{2,12})</u.exec(html);
  if (structMatch) {
    const st = stripHtml(structMatch[1]);
    if (/结构|独体/u.test(st)) {
      entry.structure = st;
      verified.add('structure');
    }
  }

  const idsMatch = /([⿰⿱⿲⿳⿴⿵⿶⿷⿸⿹⿺⿻][\u4e00-\u9fff\u2e80-\u2fdf\u3400-\u4dbf]{2,6})/u.exec(html);
  if (idsMatch) {
    const parsedIds = parseIdsSequence(idsMatch[1]);
    if (parsedIds) {
      entry.components = parsedIds.components;
      entry.componentText = parsedIds.componentText;
      verified.add('components');
      if (!entry.structure) {
        entry.structure = parsedIds.structure;
        verified.add('structure');
      }
    }
  }

  // Some entries name both components in the modern character card. A phonetic-only
  // analysis or an old historical spelling is insufficient to reconstruct the glyph.
  const analysis=/字形分析<\/span>\s*<span[^>]*>形声[；，,]从(\p{Script=Han})[、，,](\p{Script=Han})声<\/span>/u.exec(html);
  if(!entry.components && analysis && entry.structure==='左右结构' && analysis[1]===entry.radical){
    entry.components=[analysis[1],analysis[2]];
    entry.componentText=entry.components.join('＋');
    verified.add('components');
  }
  const pyMatches = [...html.matchAll(/<span class="(?:dicpy|meta-pinyin)">([^<]{1,24})</gu)]
    .map((m) => stripHtml(m[1]))
    .filter((p) => /^[a-zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü\s]+$/iu.test(p));
  if (pyMatches.length > 0) {
    const uniq = [...new Set(pyMatches)];
    entry.pinyins = uniq.map((pinyin) => ({ pinyin }));
    verified.add('pinyin');
  }

  const strokeNameMatch = /笔顺读写<\/span>\s*<[^>]*>([^<]{2,200})</u.exec(html);
  if (strokeNameMatch) {
    const strokes = stripHtml(strokeNameMatch[1])
      .split(/[、,，\s]+/u)
      .map((s) => s.trim())
      .filter((s) => /^[\u4e00-\u9fff]{1,6}$/u.test(s));
    if (strokes.length > 0) {
      entry.strokes = strokes;
      entry.strokeCount = strokes.length;
      verified.add('strokes');
    }
  } else {
    // Five-category codes combine 点/捺 and 横/提. They establish a count, not the detailed names.
    const numeric=/(?:笔顺编号|笔顺)<\/span>\s*<[^>]*>([1-5]{1,64})</u.exec(html);
    if(numeric) entry.strokeCount=numeric[1].length;
  }

  entry.verifiedFields = [...verified];
  return entry.verifiedFields.length > 0 ? entry : null;
}

/** Parse public 萌典 JSON (`https://www.moedict.tw/uni/<char>`) conservatively. */
export function parseMoedictJson(char: string, raw: unknown, url: string): HanziEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.title !== char) return null;
  const verified = new Set<HanziField>();
  const entry: HanziEntry = {
    char,
    standard: '教育部《重編國語辭典修訂本》（萌典）',
    source: { title: `萌典 · 「${char}」`, url, date: null },
    verifiedFields: [],
  };

  if (typeof obj.radical === 'string' && obj.radical.trim()) {
    entry.radical = obj.radical.trim();
    entry.radicalName = radicalSpokenName(entry.radical);
    verified.add('radical');
  }
  if (typeof obj.stroke_count === 'number' && Number.isInteger(obj.stroke_count) && obj.stroke_count > 0) {
    entry.strokeCount = obj.stroke_count;
  }

  if (Array.isArray(obj.heteronyms)) {
    const pinyins: HanziPinyinSense[] = [];
    for (const h of obj.heteronyms) {
      if (!h || typeof h !== 'object') continue;
      const hr = h as Record<string, unknown>;
      const py = typeof hr.pinyin === 'string' ? hr.pinyin.trim() : '';
      if (!py) continue;
      const words: string[] = [];
      let meaning: string | undefined;
      if (Array.isArray(hr.definitions)) {
        for (const d of hr.definitions) {
          if (!d || typeof d !== 'object') continue;
          const dr = d as Record<string, unknown>;
          if (!meaning && typeof dr.def === 'string' && dr.def.trim()) meaning = dr.def.trim();
          if (Array.isArray(dr.example)) {
            for (const ex of dr.example) {
              if (typeof ex !== 'string') continue;
              for (const m of ex.matchAll(/「([\u4e00-\u9fff]{2,8})」/gu)) {
                if (m[1].includes(char)) words.push(m[1]);
              }
            }
          }
        }
      }
      pinyins.push({ pinyin: py, words: [...new Set(words)], meaning });
    }
    if (pinyins.length > 0) {
      entry.pinyins = pinyins;
      verified.add('pinyin');
    }
  }

  entry.verifiedFields = [...verified];
  return entry.verifiedFields.length > 0 ? entry : null;
}

export function parseMoedictWordJson(word: string, char: string, raw: unknown, url: string): WordPronunciation | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.title !== word || !Array.isArray(obj.heteronyms)) return null;
  const wordChars = Array.from(word);
  const idx = wordChars.indexOf(char);
  if (idx < 0) return null;
  for (const h of obj.heteronyms) {
    if (!h || typeof h !== 'object') continue;
    const hr = h as Record<string, unknown>;
    if (typeof hr.pinyin !== 'string') continue;
    const syllables = hr.pinyin.trim().split(/\s+/u).filter(Boolean);
    if (syllables.length === wordChars.length) {
      let meaning: string | undefined;
      if (Array.isArray(hr.definitions) && hr.definitions[0] && typeof hr.definitions[0] === 'object') {
        const def = (hr.definitions[0] as Record<string, unknown>).def;
        if (typeof def === 'string') meaning = def.trim();
      }
      return {
        word,
        char,
        pinyin: syllables[idx],
        meaning,
        source: { title: `萌典 · 词条「${word}」`, url, date: null },
        standard: '教育部《重編國語辭典修訂本》（萌典）',
      };
    }
  }
  return null;
}

const DEFAULT_TIMEOUT_MS = 4_500;
const MAX_DICT_BYTES = 262_144;

export function createPublicHanziProvider(fetchImpl: typeof fetch = fetch): HanziProvider {
  return {
    async lookupChar(char: string, signal: AbortSignal): Promise<HanziEntry | null> {
      signal.throwIfAborted();
      if (!CJK_CHAR.test(char)) return null;
      const encoded = encodeURIComponent(char);
      const zdicUrl = `https://zdic.net/hans/${encoded}`;
      const moeUrl = `https://www.moedict.tw/uni/${encoded}`;

      let zdicEntry: HanziEntry | null = null;
      try {
        const res = await fetchImpl(zdicUrl, {
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)]),
          headers: { Accept: 'text/html', 'User-Agent': 'xiaoke-personal-dict/1.0' },
        });
        const html = await readBoundedText(res, MAX_DICT_BYTES, signal);
        zdicEntry = parseZdicHtml(char, html, zdicUrl);
      } catch (err) {
        if (signal.aborted) throw err;
      }

      if (zdicEntry && zdicEntry.verifiedFields.includes('radical') && zdicEntry.verifiedFields.includes('components') && zdicEntry.verifiedFields.includes('pinyin')) {
        return zdicEntry;
      }

      let moeEntry: HanziEntry | null = null;
      try {
        const res = await fetchImpl(moeUrl, {
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)]),
          headers: { Accept: 'application/json', 'User-Agent': 'xiaoke-personal-dict/1.0' },
        });
        const text = await readBoundedText(res, MAX_DICT_BYTES, signal);
        moeEntry = parseMoedictJson(char, JSON.parse(text), moeUrl);
      } catch (err) {
        if (signal.aborted) throw err;
      }

      if (!zdicEntry) return moeEntry;
      if (!moeEntry) return zdicEntry;
      return mergeHanziEntries(zdicEntry, moeEntry);
    },

    async lookupWord(word: string, char: string, signal: AbortSignal): Promise<WordPronunciation | null> {
      signal.throwIfAborted();
      if (!/^[\u4e00-\u9fff]{2,8}$/u.test(word) || !word.includes(char)) return null;
      const primary=`https://zdic.net/hans/${encodeURIComponent(word)}`;
      try {
        const res=await fetchImpl(primary,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(DEFAULT_TIMEOUT_MS)])});
        const html=await readBoundedText(res,MAX_DICT_BYTES,signal);
        const title=/<title>([^<]+)<\/title>/iu.exec(html)?.[1];
        const pronunciation=/<span class="meta-pinyin">([^<]+)/u.exec(html)?.[1].trim().split(/\s+/u);
        const letters=Array.from(word);
        const at=letters.indexOf(char);
        if(title?.startsWith(word+'的意思|') && at>=0 && letters.lastIndexOf(char)===at &&
           pronunciation?.length===letters.length && pronunciation.every(s=>/^[a-züāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]+$/iu.test(s))){
          return {word,char,pinyin:pronunciation[at],source:{title:`汉典 · 词条「${word}」`,url:primary,date:null},standard:'汉典'};
        }
      } catch(err){if(signal.aborted)throw err;}
      const url = `https://www.moedict.tw/uni/${encodeURIComponent(word)}`;
      try {
        const res = await fetchImpl(url, {
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)]),
          headers: { Accept: 'application/json', 'User-Agent': 'xiaoke-personal-dict/1.0' },
        });
        const text = await readBoundedText(res, MAX_DICT_BYTES, signal);
        return parseMoedictWordJson(word, char, JSON.parse(text), url);
      } catch (err) {
        if (signal.aborted) throw err;
        return null;
      }
    },
  };
}

function mergeHanziEntries(base: HanziEntry, extra: HanziEntry): HanziEntry {
  const verified = new Set<HanziField>(base.verifiedFields);
  const merged: HanziEntry = { ...base, verifiedFields: [] };
  if (!verified.has('radical') && extra.verifiedFields.includes('radical') && extra.radical) {
    merged.radical = extra.radical;
    merged.radicalName = extra.radicalName ?? radicalSpokenName(extra.radical);
    verified.add('radical');
  }
  if (!verified.has('structure') && extra.verifiedFields.includes('structure') && extra.structure) {
    merged.structure = extra.structure;
    verified.add('structure');
  }
  if (!verified.has('components') && extra.verifiedFields.includes('components') && extra.components?.length) {
    merged.components = extra.components;
    merged.componentText = extra.componentText ?? extra.components.join('＋');
    verified.add('components');
  }
  if (!verified.has('pinyin') && extra.verifiedFields.includes('pinyin') && extra.pinyins?.length) {
    merged.pinyins = extra.pinyins;
    verified.add('pinyin');
  } else if (extra.pinyins?.some((p) => p.words?.length) && !base.pinyins?.some((p) => p.words?.length)) {
    merged.pinyins = extra.pinyins;
    verified.add('pinyin');
  }
  if (!verified.has('strokes') && extra.verifiedFields.includes('strokes') && extra.strokes?.length) {
    merged.strokes = extra.strokes;
    merged.strokeCount = extra.strokeCount ?? extra.strokes.length;
    verified.add('strokes');
  }
  merged.fieldSources={...base.fieldSources};
  for(const field of verified){
    if(!base.verifiedFields.includes(field) || (field==='pinyin' && merged.pinyins===extra.pinyins)){
      merged.fieldSources[field]=extra.fieldSources?.[field] ?? extra.source;
    }
  }
  merged.verifiedFields = [...verified];
  return merged;
}

type CachedEntry = { entry: HanziEntry; cachedAt: number };
type CachedWord = { item: WordPronunciation; cachedAt: number };

export class HanziDictionary {
  private readonly provider: HanziProvider;
  private readonly cache = new Map<string, CachedEntry>();
  private readonly wordCache = new Map<string, CachedWord>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly nowFn: () => number;

  constructor(options: { provider?: HanziProvider; ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.provider = options.provider ?? createPublicHanziProvider();
    this.ttlMs = options.ttlMs ?? 24 * 3_600_000;
    this.maxEntries = options.maxEntries ?? 256;
    this.nowFn = options.now ?? (() => Date.now());
  }

  getCached(char: string): HanziEntry | undefined {
    const slot = this.cache.get(char);
    if (!slot) return undefined;
    if (this.nowFn() - slot.cachedAt > this.ttlMs) {
      this.cache.delete(char);
      return undefined;
    }
    return slot.entry;
  }

  private putCache(char: string, entry: HanziEntry): void {
    this.cache.delete(char);
    if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(char, { entry, cachedAt: this.nowFn() });
  }

  private putWordCache(key: string, item: WordPronunciation): void {
    this.wordCache.delete(key);
    if (this.wordCache.size >= this.maxEntries) {
      const oldest = this.wordCache.keys().next().value;
      if (oldest !== undefined) this.wordCache.delete(oldest);
    }
    this.wordCache.set(key, { item, cachedAt: this.nowFn() });
  }

  async resolve(
    query: HanziQuery,
    signal: AbortSignal,
    opts: { forceRefresh?: boolean; allowProvider?: boolean } = {},
  ): Promise<HanziAnswer> {
    signal.throwIfAborted();
    if (query.kind === 'homophone') {
      return {
        text: `读作「${query.syllable}」的同音字有很多，请组个词告诉我你要查哪一个字。`,
        asked: 'homophone',
        verifiedFields: [],
        missingFields: [],
        sources: [],
        cacheHit: false,
        providerCalls: 0,
      };
    }

    const { char, words, asked, requiredFields } = query;
    const allowProvider = opts.allowProvider ?? true;
    let providerCalls = 0;
    let cacheHit = false;
    let entry = opts.forceRefresh ? undefined : this.getCached(char);

    const hasAllRequired = (e: HanziEntry | undefined) =>
      Boolean(e && requiredFields.every((f) => e.verifiedFields.includes(f)));

    if (entry && hasAllRequired(entry)) {
      cacheHit = true;
    } else if (allowProvider) {
      providerCalls += 1;
      const fresh = await this.provider.lookupChar(char, signal, requiredFields);
      signal.throwIfAborted();
      if (fresh) {
        entry = entry ? mergeHanziEntries(fresh, entry) : fresh;
        this.putCache(char, entry);
      }
    } else if (!entry) {
      return {
        text: `当前已关闭联网查询，暂时无法在线查证「${char}」的字典资料。`,
        char,
        words,
        asked,
        verifiedFields: [],
        missingFields: [...requiredFields],
        sources: [],
        cacheHit: false,
        providerCalls: 0,
      };
    }

    // Handle multi-word or context-word polyphone pronunciation.
    if (asked === 'pinyin' && words.length > 0) {
      const resolvedWords: Array<{ word: string; pinyin?: string; source?: HanziSource }> = [];
      const extraSources: HanziSource[] = [];

      for (const word of words) {
        signal.throwIfAborted();
        const fromEntry = entry?.pinyins?.find((p) => p.words?.includes(word));
        if (fromEntry) {
          resolvedWords.push({ word, pinyin: fromEntry.pinyin, source: entry?.source });
          continue;
        }
        const wordKey = `${word}:${char}`;
        const cachedW = opts.forceRefresh ? undefined : this.wordCache.get(wordKey);
        if (cachedW && this.nowFn() - cachedW.cachedAt <= this.ttlMs) {
          resolvedWords.push({ word, pinyin: cachedW.item.pinyin, source: cachedW.item.source });
          extraSources.push(cachedW.item.source);
          continue;
        }
        if (allowProvider && this.provider.lookupWord) {
          providerCalls += 1;
          const found = await this.provider.lookupWord(word, char, signal);
          signal.throwIfAborted();
          if (found) {
            this.putWordCache(wordKey, found);
            resolvedWords.push({ word, pinyin: found.pinyin, source: found.source });
            extraSources.push(found.source);
            continue;
          }
        }
        // Single-reading character with verified pinyin applies to the word.
        if (entry?.verifiedFields.includes('pinyin') && entry.pinyins?.length === 1) {
          resolvedWords.push({ word, pinyin: entry.pinyins[0].pinyin, source: entry.source });
          continue;
        }
        resolvedWords.push({ word });
      }

      const foundAny = resolvedWords.some((r) => r.pinyin);
      const missingAny = resolvedWords.some((r) => !r.pinyin);
      const parts = resolvedWords.map((r) =>
        r.pinyin ? `在「${r.word}」里读 ${r.pinyin}` : `「${r.word}」里的读音暂未在字典中核实`,
      );
      const sources = buildSources(char, entry, foundAny ? ['pinyin'] : [], extraSources);
      return {
        text: foundAny
          ? `「${char}」字：${parts.join('；')}。`
          : `没有在可用字典里查到「${char}」在${words.map((w) => `「${w}」`).join('、')}中的确切读音。`,
        display: `${char}（${resolvedWords.filter((r) => r.pinyin).map((r) => `${r.word}:${r.pinyin}`).join(' / ') || '未核实'}）`,
        char,
        words,
        asked,
        entry,
        verifiedFields: foundAny ? ['pinyin'] : [],
        missingFields: missingAny ? ['pinyin'] : [],
        sources,
        cacheHit: cacheHit && providerCalls === 0,
        providerCalls,
      };
    }

    if (!entry) {
      return {
        text: `这次没有在可用字典里查到「${char}」的核实资料，我不能替你编造。`,
        char,
        words,
        asked,
        verifiedFields: [],
        missingFields: [...requiredFields],
        sources: [],
        cacheHit: false,
        providerCalls,
      };
    }

    const verifiedFields = entry.verifiedFields;
    const missingFields = requiredFields.filter((f) => !verifiedFields.includes(f));
    const radName = radicalSpokenName(entry.radical, entry.radicalName);
    const compText = entry.componentText ?? (entry.components?.length ? entry.components.join('＋') : undefined);
    const display = compText ? `${char}（${compText}）` : entry.radical ? `${char}（部首：${entry.radical}）` : char;
    const sources = buildSources(char, entry, verifiedFields);

    if (asked === 'strokes') {
      if (verifiedFields.includes('strokes') && entry.strokes?.length) {
        const count = entry.strokeCount ?? entry.strokes.length;
        return {
          text: `「${char}」共 ${count} 画，笔顺依次是：${entry.strokes.join('、')}。`,
          display,
          char,
          words,
          asked,
          entry,
          verifiedFields,
          missingFields: [],
          sources,
          cacheHit,
          providerCalls,
        };
      }
      const verifiedNote = radName ? `目前只核实了它的部首是${radName}，` : '';
      return {
        text: `${verifiedNote}「${char}」的笔顺字段未查到，我没有逐笔依据，不能替你编造。`,
        display,
        char,
        words,
        asked,
        entry,
        verifiedFields,
        missingFields: ['strokes'],
        sources,
        cacheHit,
        providerCalls,
      };
    }

    if (asked === 'radical') {
      if (verifiedFields.includes('radical') && entry.radical) {
        const spoken = radName && radName !== `${entry.radical}部` ? `${radName}（${entry.radical}）` : `${radName ?? entry.radical}`;
        const extra = compText ? `，字形写作 ${char}（${compText}）` : '';
        return {
          text: `「${char}」的部首是${spoken}${extra}。`,
          display,
          char,
          words,
          asked,
          entry,
          verifiedFields,
          missingFields: [],
          sources,
          cacheHit,
          providerCalls,
        };
      }
      return {
        text: `字典记录里未查到「${char}」的部首字段。`,
        display,
        char,
        words,
        asked,
        entry,
        verifiedFields,
        missingFields: ['radical'],
        sources,
        cacheHit,
        providerCalls,
      };
    }

    if (asked === 'pinyin') {
      if (verifiedFields.includes('pinyin') && entry.pinyins?.length) {
        const list = entry.pinyins.map((p) => p.pinyin).join('、');
        const note = entry.pinyins.length > 1 ? '（多音字，可组词确认具体读音）' : '';
        return {
          text: `「${char}」读 ${list}${note}。`,
          display: `${char}（${list}）`,
          char,
          words,
          asked,
          entry,
          verifiedFields,
          missingFields: [],
          sources,
          cacheHit,
          providerCalls,
        };
      }
      return {
        text: `字典记录里未查到「${char}」的读音字段。`,
        display,
        char,
        words,
        asked,
        entry,
        verifiedFields,
        missingFields: ['pinyin'],
        sources,
        cacheHit,
        providerCalls,
      };
    }

    // 'writing' or 'components'
    const segments: string[] = [];
    if (compText) {
      segments.push(`${char}（${compText}）`);
    } else {
      segments.push(`「${char}」`);
    }
    if (entry.structure && verifiedFields.includes('structure')) {
      segments.push(entry.structure);
    }
    if (entry.components?.length && verifiedFields.includes('components')) {
      const left = entry.components[0];
      const leftSpoken = radicalSpokenName(left, left === entry.radical ? entry.radicalName : undefined);
      const isLeftRight = entry.structure === '左右结构' && entry.components.length === 2;
      const isTopBottom = entry.structure === '上下结构' && entry.components.length === 2;
      if (isLeftRight) {
        const leftDesc = leftSpoken && leftSpoken !== `${left}部` ? leftSpoken : `「${left}」`;
        segments.push(`左边是${leftDesc}，右边是「${entry.components[1]}」`);
      } else if (isTopBottom) {
        const topDesc = leftSpoken && leftSpoken !== `${left}部` ? leftSpoken : `「${left}」`;
        segments.push(`上边是${topDesc}，下边是「${entry.components[1]}」`);
      } else {
        segments.push(`由 ${entry.components.join(' 和 ')} 组成`);
      }
    } else if (verifiedFields.includes('radical') && entry.radical) {
      segments.push(`部首是${radName ?? entry.radical}`);
      segments.push('具体部件拆分暂未查到');
    } else {
      return {
        text: `字典记录里未查到「${char}」的部首或部件拆分字段。`,
        display,
        char,
        words,
        asked,
        entry,
        verifiedFields,
        missingFields,
        sources,
        cacheHit,
        providerCalls,
      };
    }

    const prefix = words.length ? `${words[0]}的` : '';
    return {
      text: `${prefix}${segments.join('，')}。`,
      display,
      char,
      words,
      asked,
      entry,
      verifiedFields,
      missingFields,
      sources,
      cacheHit,
      providerCalls,
    };
  }
}

function buildSources(
  char: string,
  entry: HanziEntry | undefined,
  verifiedFields: readonly HanziField[],
  extra: readonly HanziSource[] = [],
): HanziSource[] {
  const out: HanziSource[] = [];
  const seen = new Set<string>();
  if(entry){
    const groups=new Map<string,{source:HanziSource;fields:string[]}>();
    for(const field of verifiedFields){
      const source=entry.fieldSources?.[field] ?? entry.source;
      const url=validPublicUrl(source.url);
      if(!url)continue;
      const group=groups.get(url) ?? {source,fields:[]};
      group.fields.push(FIELD_LABELS[field]); groups.set(url,group);
    }
    for(const [url,{source,fields}] of groups){
      out.push({title:`${source.title}（已核实：${fields.join('、')}）`,url,date:source.date});seen.add(url);
    }
  }
  for (const s of extra) {
    const url = validPublicUrl(s.url);
    if (url && !seen.has(url)) {
      out.push({ title: `${s.title}（字「${char}」读音）`, url, date: s.date });
      seen.add(url);
    }
  }
  return out;
}
