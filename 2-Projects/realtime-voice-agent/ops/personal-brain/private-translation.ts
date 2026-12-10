/**
 * Scenario 19: Bilingual translation reusing the currently locked model,
 * preserving model numbers / proper nouns / measurements verbatim,
 * separating playback-only controls (slow read / read original) from re-translation,
 * and reporting honest language service availability.
 */

export type LanguageCode = 'en' | 'zh' | 'ja' | 'ko' | 'fr' | 'de' | 'es';

export type LanguageInfo = {
  code: LanguageCode;
  label: string;
  aliases: string[];
};

export const SUPPORTED_LANGUAGES: readonly LanguageInfo[] = Object.freeze([
  { code: 'en', label: '英文', aliases: ['英文', '英语', '美式英语', '英式英语', 'english', 'en'] },
  { code: 'zh', label: '中文', aliases: ['中文', '汉语', '普通话', '简体中文', 'chinese', 'zh'] },
  { code: 'ja', label: '日文', aliases: ['日文', '日语', 'japanese', 'ja'] },
  { code: 'ko', label: '韩文', aliases: ['韩文', '韩语', 'korean', 'ko'] },
  { code: 'fr', label: '法文', aliases: ['法文', '法语', 'french', 'fr'] },
  { code: 'de', label: '德文', aliases: ['德文', '德语', 'german', 'de'] },
  { code: 'es', label: '西班牙文', aliases: ['西班牙文', '西班牙语', '西语', 'spanish', 'es'] },
]);

export type PreservedToken = {
  raw: string;
  kind: 'code' | 'measurement' | 'proper_noun';
  number?: string;
  unitAliases?: string[];
};

export type TranslationState = {
  sourceText: string;
  translatedText: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  targetLabel: string;
  preservedTokens: PreservedToken[];
  model?: string;
  updatedAt: number;
};

export type TranslationModelRequest = {
  sourceText: string;
  targetLang: LanguageCode;
  targetLabel: string;
  preservedTokens: PreservedToken[];
  alternativeTo?: string;
  styleHint?: string;
  systemPrompt: string;
  userPrompt: string;
};

export type TranslationModelReceipt = {
  provider: string;
  profile: string | null;
  requestedModel: string;
  responseModel: string | null;
};

export type TranslationModelResponse = {
  text: string;
  model?: string;
  provider?: string;
  receipt?: TranslationModelReceipt;
};

export type TranslationServiceStatus = {
  available: boolean;
  reason?: string;
  onlineLanguages?: LanguageCode[];
  offlineLanguages?: LanguageCode[];
};

export type TranslationProvider = {
  status?: () => TranslationServiceStatus;
  translate(request: TranslationModelRequest, signal: AbortSignal): Promise<TranslationModelResponse>;
};

export type TranslationPlaybackDirective = {
  target: 'translated' | 'source';
  lang: LanguageCode;
  rate: 'normal' | 'slow';
  text: string;
};

export type TranslationOutcome = {
  ok: boolean;
  action: 'translate' | 'retranslate' | 'playback' | 'languages' | 'unavailable';
  text: string;
  bilingual?: {
    source: string;
    translated: string;
    sourceLang: LanguageCode;
    targetLang: LanguageCode;
    targetLabel: string;
    preservedTokens: string[];
  };
  playback?: TranslationPlaybackDirective;
  modelCalls: number;
  modelReceipt?: TranslationModelReceipt;
  nextState?: TranslationState;
};

const UNIT_EQUIVALENTS: Readonly<Record<string, string[]>> = Object.freeze({
  '毫米': ['毫米', 'mm', 'millimeter', 'millimeters', 'millimetre', 'millimetres'],
  '厘米': ['厘米', 'cm', 'centimeter', 'centimeters', 'centimetre', 'centimetres'],
  '米': ['米', 'm', 'meter', 'meters', 'metre', 'metres'],
  '公里': ['公里', '千米', 'km', 'kilometer', 'kilometers', 'kilometre', 'kilometres'],
  '千米': ['千米', '公里', 'km', 'kilometer', 'kilometers', 'kilometre', 'kilometres'],
  '克': ['克', 'g', 'gram', 'grams'],
  '千克': ['千克', '公斤', 'kg', 'kilogram', 'kilograms'],
  '公斤': ['公斤', '千克', 'kg', 'kilogram', 'kilograms'],
  '毫升': ['毫升', 'mL', 'milliliter', 'milliliters', 'millilitre', 'millilitres'],
  '升': ['升', 'L', 'liter', 'liters', 'litre', 'litres'],
  '伏': ['伏', 'V', 'volt', 'volts'],
  '安': ['安', 'A', 'amp', 'amps', 'ampere', 'amperes'],
  '瓦': ['瓦', 'W', 'watt', 'watts'],
  '赫兹': ['赫兹', 'Hz', 'hertz'],
  '度': ['度', '°', 'deg', 'degree', 'degrees'],
  '摄氏度': ['摄氏度', '°C', 'degrees Celsius', 'degree Celsius'],
  '华氏度': ['华氏度', '°F', 'degrees Fahrenheit', 'degree Fahrenheit'],
  '%': ['%', 'percent', '百分之'],
});

const unitsByAlias = new Map<string, readonly string[]>();
for (const aliases of Object.values(UNIT_EQUIVALENTS)) {
  for (const alias of aliases) unitsByAlias.set(alias.toLowerCase(), aliases);
}
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const unitPattern = [...unitsByAlias.keys()].filter(unit => unit !== '百分之')
  .sort((a, b) => b.length - a.length)
  .map(unit => escapePattern(unit) + (/[a-z]$/i.test(unit) ? '(?![a-z0-9])' : ''))
  .join('|');
const numberPattern = '[+−-]?\\d+(?:[.,]\\d+)?';
const quantityPattern = new RegExp('(?<![a-z0-9_.+\\-])(' + numberPattern + ')\\s*[-‐‑]?\\s*(' + unitPattern
  + ')|百分之\\s*(' + numberPattern + ')', 'giu');

export function lookupLanguage(raw: string): LanguageInfo | undefined {
  const key = raw.trim().toLowerCase();
  return SUPPORTED_LANGUAGES.find((l) => l.aliases.includes(key));
}

/** Extract model numbers, alphanumeric identifiers, and numeric measurements to keep intact. */
export function extractPreservedTokens(sourceText: string, explicitKeep: readonly string[] = []): PreservedToken[] {
  const tokens: PreservedToken[] = [];
  const seen = new Set<string>();
  const add = (tok: PreservedToken) => {
    const k = `${tok.kind}:${tok.raw}`;
    if (!seen.has(k)) {
      seen.add(k);
      tokens.push(tok);
    }
  };

  for (const name of explicitKeep) {
    const cleaned = name.trim();
    if (cleaned) add({ raw: cleaned, kind: 'proper_noun' });
  }

  const measurements = [...sourceText.matchAll(quantityPattern)];
  // Alphanumeric model codes & identifiers: AX-17, B2, S24, USB-C, v2.1, Pro-Max2
  const codeRe = /(?<![A-Za-z0-9])(?:[A-Za-z]{1,8}[-_./]?\d+[A-Za-z0-9._-]*|\d+[A-Za-z]{1,4}(?:[-_][A-Za-z0-9]+)?)(?![A-Za-z0-9])/gu;
  for (const m of sourceText.matchAll(codeRe)) {
    const val = m[0].replace(/[._-]+$/u, '');
    // A compact unit such as 12V is a quantity, and may be translated as 12 伏.
    if (measurements.some(q => m.index >= q.index && m.index < q.index + q[0].length)) continue;
    add({ raw: val, kind: 'code' });
  }

  for (const m of measurements) {
    const unit = m[2] ?? '百分之';
    add({
      raw: m[0],
      kind: 'measurement',
      number: m[1] ?? m[3],
      unitAliases: [...unitsByAlias.get(unit.toLowerCase())!],
    });
  }

  return tokens;
}

export function verifyPreservedTokens(translatedText: string, preserved: readonly PreservedToken[]): string[] {
  const quantityText = translatedText.normalize('NFKC').replace(/−/g, '-');
  return preserved.filter(token => {
    if (token.kind !== 'measurement') {
      const start = /^[a-z0-9_]/i.test(token.raw) ? '(?<![A-Za-z0-9_])' : '';
      const end = /[a-z0-9_]$/i.test(token.raw) ? '(?![A-Za-z0-9_])' : '';
      return !new RegExp(start + escapePattern(token.raw) + end, 'u').test(translatedText);
    }
    if (!token.number) return true;
    const number = escapePattern(token.number.replace(/−/g, '-').replace(',', '.')).replace('\\.', '[.,]');
    const hasQuantity = token.unitAliases?.some(unit => {
      if (unit === '百分之') return new RegExp('百分之\\s*' + number + '(?!\\d|[.,]\\d)', 'u').test(quantityText);
      // English accepts both “3.5 mm” and attributive “3.5-millimeter”.
      const suffix = /[a-z]$/i.test(unit) ? '(?![a-z0-9])' : '';
      return new RegExp('(?<![a-z0-9.+-])(?<!\\d,)' + number + '\\s*[-‐‑]?\\s*' + escapePattern(unit) + suffix, 'iu').test(quantityText);
    });
    return !hasQuantity;
  }).map(token => token.raw);
}

// Some model replies keep a Chinese unit inside an otherwise English sentence.
// Convert only quantities present in the source, without inferring or converting their value.
function englishUnitSymbols(text: string, preserved: readonly PreservedToken[]): string {
  return text.replace(quantityPattern, (raw, value: string | undefined, suffix: string | undefined, percent: string | undefined) => {
    const unit = suffix ?? '百分之';
    if (!/\p{Script=Han}/u.test(unit)) return raw;
    const number = (value ?? percent)!.replace(',', '.');
    const match = preserved.find(token => token.kind === 'measurement' &&
      token.number?.replace(',', '.') === number && token.unitAliases?.includes(unit));
    const symbol = match?.unitAliases?.find(alias => !/\p{Script=Han}/u.test(alias));
    if (!symbol) return raw;
    return symbol === '%' ? number + symbol : number + ' ' + symbol;
  });
}

function guessSourceLang(text: string): LanguageCode {
  if (/[\u4e00-\u9fff]/u.test(text)) return 'zh';
  if (/[\u3040-\u30ff]/u.test(text)) return 'ja';
  if (/[\uac00-\ud7af]/u.test(text)) return 'ko';
  return 'en';
}

export type TranslationIntent =
  | { kind: 'languages' }
  | { kind: 'playback'; target: 'translated' | 'source'; rate: 'normal' | 'slow' }
  | { kind: 'retranslate'; styleHint?: string }
  | { kind: 'translate'; sourceText: string; targetLang: LanguageCode; targetLabel: string; explicitKeep: string[]; slowAfter?: boolean };

const LANG_WORDS = SUPPORTED_LANGUAGES.flatMap((l) => l.aliases)
  .sort((a, b) => b.length - a.length)
  .map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

// Parse a whole playback instruction so a question about the words “慢读英文” stays a question.
const replayLanguage = new RegExp(LANG_WORDS, 'iu');
const replayLabel = `(?:原文|原话|原本|译文|译本|翻译结果|(?:${LANG_WORDS})(?:的?(?:原文|译文|版本|版))?)`;
const replayObject = `(?:刚才的?|刚刚的?|上一句的?|上段的?)?(?:这|那)?(?:一?段|一?句|个)?${replayLabel}`;
const slower = '慢(?:一点儿?|点儿?|一些|些)?';
const readVerb = '(?:朗读|朗诵|播放|读|念|播)';
const repeat = '(?:一遍|一下|一次)?';
const statedRate = '(?:(?:按(?:照)?|用)(?:正常|原来|原本|慢速|较慢|更慢)(?:的)?(?:语速|速度)?)?';
const readAction = `${statedRate}(?:再|重新|重)?(?:${slower}|放慢(?:速度|语速)?)?${readVerb}(?:得?${slower})?${repeat}`;
const readPrefix = '^(?:请你?|麻烦你?|你)?(?:帮我|给我|能不能|可以)?';
const readSuffix = '(?:吧|呗|好吗|可以吗|吗)?[。！？!?.]*$';
const objectFirst = new RegExp(`${readPrefix}(?:把|将)?(${replayObject})[，,]?${readAction}${readSuffix}`, 'iu');
const verbFirst = new RegExp(`${readPrefix}${readAction}(${replayObject})?${repeat}${readSuffix}`, 'iu');
function playbackInstruction(text: string, prior?: TranslationState): TranslationIntent | undefined {
  const match = objectFirst.exec(text) ?? verbFirst.exec(text);
  if (!match) return undefined;
  const label = match[1] ?? '';
  // A bare “说” or “读” does not select a recording.
  if (!label && !/慢|一遍|一次|一下|重读|重播/u.test(text)) return undefined;
  const language = lookupLanguage(replayLanguage.exec(label)?.[0] ?? '')?.code;
  const source = /原文|原话|原本/u.test(label);
  const translated = /译文|译本|翻译结果/u.test(label);
  if (prior && language) {
    if (source && prior.sourceLang !== language || translated && prior.targetLang !== language) return undefined;
    if (prior.sourceLang !== language && prior.targetLang !== language) return undefined;
  }
  const matchesSource = !!language && language === prior?.sourceLang && language !== prior?.targetLang;
  return {
    kind: 'playback',
    target: source || (!translated && matchesSource) ? 'source' : 'translated',
    rate: /慢/u.test(text) ? 'slow' : 'normal',
  };
}

export function parseTranslationIntent(rawText: string, prior?: TranslationState, translationTopic = false): TranslationIntent | undefined {
  const raw = rawText.trim();
  if (!raw || raw.length > 2_000) return undefined;
  const cleaned = raw.normalize('NFKC').replace(/^(?:小可[，,\s]*)/u, '').trim();

  // 1. Language availability inquiry
  if (/^(?:请问)?(?:你)?(?:现在|目前)?(?:能|可以|支持)(?:(?:离线)?翻译(?:哪些|什么|几种)语言|(?:哪些|什么|几种)(?:离线)?翻译语言)|支持离线翻译吗|有哪些(?:可用)?翻译语言/u.test(cleaned)) {
    return { kind: 'languages' };
  }

  // 2. Playback-only controls on existing translation (ZERO model requests!)
  if (prior || translationTopic) {
    const playback = playbackInstruction(cleaned, prior);
    if (playback) return playback;

    // 3. Re-translation request (triggers a NEW model request)
    const retranslate = /^(?:帮我|请|你)?(?:再)?(?:换个译法|换一种译法|换种译法|换个说法|换一种说法|重新翻译|重译|再翻一遍|再翻译一遍|换个更.+的译法)(?:吧|呗|啊|吗|呢)?[。！？!?.\s]*$/u.exec(cleaned);
    if (retranslate) {
      const styleHint = /更(.+?)的(?:译法|说法)/u.exec(cleaned)?.[1];
      return { kind: 'retranslate', styleHint };
    }
  }

  // 4. New translation request
  // Pattern A: "把这句翻成英文：..." / "帮我把「...」翻译成英文" / "翻成英文：..."
  const langRe = new RegExp(`(${LANG_WORDS})`, 'iu');
  const hasTranslateVerb = /翻译成|翻译为|译成|译为|翻成|翻为|翻译一下|用(?:英文|英语|中文|汉语|日文|日语|韩文|韩语|法文|法语|德文|德语|西班牙语|西班牙文)(?:怎么说|怎么表达|说一下)/u.test(cleaned);
  if (!hasTranslateVerb) return undefined;

  const langMatch = new RegExp(`(?:翻译成|翻译为|译成|译为|翻成|翻为|用)\\s*(${LANG_WORDS})`, 'iu').exec(cleaned)
    ?? langRe.exec(cleaned);
  const langInfo = langMatch ? lookupLanguage(langMatch[1]) : undefined;
  if (!langInfo) return undefined;

  const explicitKeep: string[] = [];
  for (const km of cleaned.matchAll(/保留[“"「『]?([^，,。！？!?\s”"」』]{1,32})[”"」』]?/gu)) {
    if (!/^(?:原样|不变|原本|型号|人名|专名|数字|产品型号)$/u.test(km[1])) {
      explicitKeep.push(km[1]);
    }
  }

  const slowAfter = /(?:再|并)?慢读(?:一遍)?/u.test(cleaned);

  // Extract the actual text to translate:
  // 4a. Colon-delimited: "把这句翻成英文：请检查 AX-17、B2、3.5 毫米"
  let sourceText = '';
  const colonIdx = cleaned.search(/[：:]/u);
  if (colonIdx >= 0) {
    const after = cleaned.slice(colonIdx + 1).trim();
    const before = cleaned.slice(0, colonIdx).trim();
    if (after && /翻译|翻成|译成|怎么说/u.test(before)) {
      sourceText = after;
    }
  }

  // 4b. Quoted text: "把「请检查 AX-17、B2、3.5 毫米」翻成英文"
  if (!sourceText) {
    const qm = /[“"「『]([^”"」』]{1,1000})[”"」』]/u.exec(cleaned);
    if (qm) sourceText = qm[1].trim();
  }

  // 4c. "把 <text> 翻译成 <lang>"
  if (!sourceText) {
    const ba = new RegExp(`(?:帮我|请你?|麻烦你?)?把\\s*(.+?)\\s*(?:翻译成|翻译为|译成|译为|翻成|翻为)\\s*(?:${LANG_WORDS})`, 'iu').exec(cleaned);
    if (ba) {
      const candidate = ba[1].replace(/^(?:这句话|这句|下面这句|以下内容|这段话)/u, '').trim();
      if (candidate) sourceText = candidate;
    }
  }

  // 4d. "<text> 翻成 <lang>" or "<text> 用英文怎么说"
  if (!sourceText) {
    const trailing = new RegExp(`^(.+?)\\s*(?:[，,]?\\s*(?:请|帮我)?(?:翻译成|翻译为|译成|译为|翻成|翻为)\\s*(?:${LANG_WORDS})|[，,]?\\s*用\\s*(?:${LANG_WORDS})\\s*(?:怎么说|怎么表达|说一下))`, 'iu').exec(cleaned);
    if (trailing) {
      const candidate = trailing[1]
        .replace(/^(?:请|帮我|给我|麻烦你?|请问|把)?(?:这句|这句话|下面这句)?/u, '')
        .trim();
      if (candidate) sourceText = candidate;
    }
  }

  // Clean trailing meta-instructions attached after source text (e.g. "，产品型号保留原样，再慢读一遍")
  sourceText = sourceText
    .replace(/[，,。]?\s*(?:产品)?(?:型号|专名|人名|数字)(?:都)?(?:保留原样|不要改|保持原样|原样保留).*$/u, '')
    .replace(/[，,。]?\s*(?:再|并)?慢读(?:一遍|一下)?[。！!？?]*$/u, '')
    .replace(/^[“"「『\s]+|[”"」』\s]+$/gu, '')
    .trim();

  if (!sourceText) return undefined;

  return {
    kind: 'translate',
    sourceText,
    targetLang: langInfo.code,
    targetLabel: langInfo.label,
    explicitKeep,
    slowAfter,
  };
}

function buildTranslationPrompt(
  sourceText: string,
  targetLabel: string,
  preserved: readonly PreservedToken[],
  alternativeTo?: string,
  styleHint?: string,
): { systemPrompt: string; userPrompt: string } {
  const tokenLines = preserved.length
    ? `以下型号、编号、专名和数值单位必须严格原样保留（型号和编号逐字一致，数值与对应单位准确保留）：${preserved.map((t) => t.raw).join('、')}。`
    : '如有专有名词、型号、编号或数字单位，请准确保留，不得擅自改写。';
  const altLine = alternativeTo
    ? `此前已有译文：“${alternativeTo}”。请给出一种不同但准确自然的新译法${styleHint ? `（风格偏向：${styleHint}）` : ''}。`
    : '';
  const systemPrompt = [
    `你是精确的双语翻译器。只输出翻译后的${targetLabel}正文，不要添加解释、引号或 Markdown。`,
    tokenLines,
    altLine,
  ].filter(Boolean).join('\n');

  return {
    systemPrompt,
    userPrompt: `请将以下内容翻译为${targetLabel}：\n${sourceText}`,
  };
}

export class PrivateTranslator {
  private readonly provider: TranslationProvider;
  private readonly nowFn: () => number;

  constructor(provider: TranslationProvider, options: { now?: () => number } = {}) {
    this.provider = provider;
    this.nowFn = options.now ?? (() => Date.now());
  }

  describeLanguages(): TranslationOutcome {
    const st: TranslationServiceStatus = this.provider.status?.() ?? { available: true };
    const onlineCodes = st.onlineLanguages ?? SUPPORTED_LANGUAGES.map((l) => l.code);
    const offlineCodes = st.offlineLanguages ?? [];
    const labelOf = (codes: readonly LanguageCode[]) =>
      codes.map((c) => SUPPORTED_LANGUAGES.find((l) => l.code === c)?.label ?? c).join('、');

    if (!st.available && offlineCodes.length === 0) {
      return {
        ok: false,
        action: 'languages',
        text: `当前云端翻译服务不可用${st.reason ? `（${st.reason}）` : ''}，本机未配置离线翻译包。`,
        modelCalls: 0,
      };
    }
    const onlinePart = st.available
      ? `当前在线可翻译语言：${labelOf(onlineCodes)}（复用当前锁定模型）。`
      : `当前在线翻译服务不可用${st.reason ? `（${st.reason}）` : ''}。`;
    const offlinePart = offlineCodes.length
      ? `已配置离线语言：${labelOf(offlineCodes)}。`
      : '目前没有可用的离线翻译语言包。';
    return {
      ok: st.available || offlineCodes.length > 0,
      action: 'languages',
      text: onlinePart + offlinePart,
      modelCalls: 0,
    };
  }

  async handle(
    intent: TranslationIntent,
    signal: AbortSignal,
    prior?: TranslationState,
  ): Promise<TranslationOutcome> {
    signal.throwIfAborted();

    if (intent.kind === 'languages') {
      return this.describeLanguages();
    }

    if (intent.kind === 'playback') {
      if (!prior) {
        return {
          ok: false,
          action: 'playback',
          text: '目前没有可朗读的译文，请再说一次需要翻译的原文。',
          modelCalls: 0,
        };
      }
      const isSource = intent.target === 'source';
      const speakText = isSource ? prior.sourceText : prior.translatedText;
      const lang = isSource ? prior.sourceLang : prior.targetLang;
      const label = isSource ? '原文' : prior.targetLabel;
      const speedDesc = intent.rate === 'slow' ? '慢速' : '正常语速';
      return {
        ok: true,
        action: 'playback',
        text: `按${speedDesc}朗读${label}：${speakText}`,
        bilingual: {
          source: prior.sourceText,
          translated: prior.translatedText,
          sourceLang: prior.sourceLang,
          targetLang: prior.targetLang,
          targetLabel: prior.targetLabel,
          preservedTokens: prior.preservedTokens.map((t) => t.raw),
        },
        playback: {
          target: intent.target,
          lang,
          rate: intent.rate,
          text: speakText,
        },
        modelCalls: 0,
        nextState: prior,
      };
    }

    // Both 'translate' and 'retranslate' require live translation service!
    // Never replay a prior translation when the service is unavailable.
    const status = this.provider.status?.();
    if (status && !status.available) {
      return {
        ok: false,
        action: 'unavailable',
        text: `当前语言翻译服务不可用${status.reason ? `（${status.reason}）` : ''}，本次未能完成翻译。`,
        modelCalls: 0,
      };
    }

    if (intent.kind === 'retranslate' && !prior) {
      return {
        ok: false,
        action: 'unavailable',
        text: '这一通还没有上一句翻译内容，请先说出要翻译的句子。',
        modelCalls: 0,
      };
    }

    const sourceText = intent.kind === 'retranslate' ? prior!.sourceText : intent.sourceText;
    const targetLang = intent.kind === 'retranslate' ? prior!.targetLang : intent.targetLang;
    const targetLabel = intent.kind === 'retranslate' ? prior!.targetLabel : intent.targetLabel;
    const preserved = intent.kind === 'retranslate'
      ? prior!.preservedTokens
      : extractPreservedTokens(sourceText, intent.explicitKeep);
    const alternativeTo = intent.kind === 'retranslate' ? prior!.translatedText : undefined;
    const styleHint = intent.kind === 'retranslate' ? intent.styleHint : undefined;

    const prompts = buildTranslationPrompt(sourceText, targetLabel, preserved, alternativeTo, styleHint);
    let modelCalls = 0;
    let response: TranslationModelResponse;
    try {
      modelCalls += 1;
      response = await this.provider.translate(
        {
          sourceText,
          targetLang,
          targetLabel,
          preservedTokens: preserved,
          alternativeTo,
          styleHint,
          ...prompts,
        },
        signal,
      );
      signal.throwIfAborted();
    } catch (err) {
      if (signal.aborted) throw err;
      const reason = err instanceof Error ? err.message : 'service_error';
      return {
        ok: false,
        action: 'unavailable',
        text: `当前语言翻译服务不可用（${reason}），本次未能完成翻译。`,
        modelCalls,
      };
    }

    let translated = response.text.trim();
    let finalReceipt = response.receipt;
    if (!translated) {
      return {
        ok: false,
        action: 'unavailable',
        text: '翻译服务返回为空，本次未能完成翻译。',
        modelCalls,
      };
    }

    // Verify all preserved tokens (model numbers, measurements, proper nouns).
    let missing = verifyPreservedTokens(translated, preserved);
    if (missing.length > 0) {
      // Retry once with explicit missing token reminder
      try {
        modelCalls += 1;
        const retry = await this.provider.translate(
          {
            sourceText,
            targetLang,
            targetLabel,
            preservedTokens: preserved,
            alternativeTo,
            styleHint,
            systemPrompt: prompts.systemPrompt + `\n上一次译文遗漏或改动了以下标记：${missing.join('、')}。必须逐字原样保留它们。`,
            userPrompt: prompts.userPrompt,
          },
          signal,
        );
        signal.throwIfAborted();
        if (retry.text.trim()) {
          translated = retry.text.trim();
          finalReceipt = retry.receipt ?? finalReceipt;
          missing = verifyPreservedTokens(translated, preserved);
        }
      } catch (err) {
        if (signal.aborted) throw err;
      }
    }

    if (missing.length) {
      return {
        ok: false, action: intent.kind, modelCalls, modelReceipt: finalReceipt,
        text: `这次译文里的${missing.join('、')}没有核对上，暂时无法提供可靠的译文。`,
      };
    }
    if (targetLang === 'en' && /\p{Script=Han}/u.test(translated)) {
      const formatted = englishUnitSymbols(translated, preserved);
      // Explicit user-specified names can themselves contain a quantity.
      if (verifyPreservedTokens(formatted, preserved).length === 0) translated = formatted;
    }
    const sourceLang = intent.kind === 'retranslate' ? prior!.sourceLang : guessSourceLang(sourceText);
    const nextState: TranslationState = {
      sourceText,
      translatedText: translated,
      sourceLang,
      targetLang,
      targetLabel,
      preservedTokens: preserved,
      model: finalReceipt?.responseModel ?? response.model,
      updatedAt: this.nowFn(),
    };

    const preservedNote = preserved.length
      ? `\n已保留标记：${preserved.map((t) => t.raw).join('、')}`
      : '';
    const text = `原文：${sourceText}\n译文（${targetLabel}）：${translated}${preservedNote}`;
    const slowAfter = intent.kind === 'translate' && Boolean(intent.slowAfter);

    return {
      ok: true,
      action: intent.kind === 'retranslate' ? 'retranslate' : 'translate',
      text,
      bilingual: {
        source: sourceText,
        translated,
        sourceLang,
        targetLang,
        targetLabel,
        preservedTokens: preserved.map((t) => t.raw),
      },
      playback: {
        target: 'translated',
        lang: targetLang,
        rate: slowAfter ? 'slow' : 'normal',
        text: translated,
      },
      modelCalls,
      modelReceipt: finalReceipt,
      nextState,
    };
  }
}
