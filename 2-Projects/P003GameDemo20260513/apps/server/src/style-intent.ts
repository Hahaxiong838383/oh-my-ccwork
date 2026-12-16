import { traitStore } from './trait-store.js';
import type { StyleTemplateKey } from './style-template.js';

/**
 * 语音调档（P1「语音指令调风格」Phase A，2026-09-03 方案 §二 S1）：孩子对小可说「你说少一点/搞笑点」→
 * 大脑在调 LLM **之前**识别并切换风格模板（写的是 P0 同一张 trait_template 表、同一条注入链、同一本账），
 * 本轮回复就用新档并自带一句答应。worker / Android 零改动。
 *
 * 纪律照搬设备命令 2b：`STYLE_VOICE_MODE=off|observe|execute`（默认 observe 只记日志不写表）；
 * 同档不重复写入，投机轮只预览，直采后由 Worker 回调确认。
 * S1 词表只收「关于小可说话方式」的显式形态，含糊句留给 Phase B 的 LLM 标记慢路（S2）。
 * 日志不带孩子原话（只记长度）；账本 note 带原话（白盒「孩子要求」归因，与其余 rule 的 trigger_quote 同口径）。
 */

export type StyleVoiceMode = 'off' | 'observe' | 'execute';
export type StyleIntentKey = StyleTemplateKey | 'default';
export type StyleIntentHit = { key: StyleIntentKey; matched: string; lane: 'S1' };
export type ApplyOutcome = 'wouldExecute' | 'executed' | 'observed' | 'suppressed' | 'noop';
export type ApplyResult = { outcome: ApplyOutcome; key: StyleIntentKey; reason?: string; reply?: string };

export const VOICE_STYLE_COOLDOWN_MS = 0;
export const VOICE_STYLE_DAILY_MAX = 100;

/** 允许连续换档，仍可通过环境变量收紧限制。 */
export function voiceStyleLimits(): { cooldownMs: number; dailyMax: number } {
  const c = Number(process.env.STYLE_VOICE_COOLDOWN_MS);
  const d = Number(process.env.STYLE_VOICE_DAILY_MAX);
  return {
    cooldownMs: Number.isFinite(c) && c >= 0 && process.env.STYLE_VOICE_COOLDOWN_MS !== undefined ? c : VOICE_STYLE_COOLDOWN_MS,
    dailyMax: Number.isFinite(d) && d >= 1 ? d : VOICE_STYLE_DAILY_MAX,
  };
}

export function styleVoiceMode(): StyleVoiceMode {
  const v = (process.env.STYLE_VOICE_MODE ?? 'observe').trim().toLowerCase();
  return v === 'off' || v === 'execute' ? v : 'observe';
}

/** 归一：去空白与标点、全角字母数字转半角、小写。中文本身不动。 */
export function normalizeForIntent(text: string): string {
  return text
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s,.!?;:'"()\[\]{}<>~`@#$%^&*+=|\\/，。！？；：、“”‘’（）【】《》…—·~]/g, '')
    .toLowerCase();
}

// 第三人称/他人主语：句里一出现就不走快路（「我妈妈话太多」「小明让你安静」交 S2 判）
const THIRD_PARTY_RE = /(妈妈|爸爸|老师|同学|哥哥|姐姐|弟弟|妹妹|爷爷|奶奶|外公|外婆|朋友|小明|他们|她们|别人|大家|他|她)/;
// 否定：短语前 ≤4 字内出现即放弃（「我不要你安静」「别搞笑」）；短语自身以「别/不要」开头的在词表里已是完整形态
const NEGATION_RE = /(不要|不用|不想|不许|不是|没有|别|不)/;

// 词表按 key 分组；组内短语长的在前（正则交替顺序即优先级）。只收显式风格诉求，不收内容诉求（「讲个笑话」≠换风格）。
const PHRASES: Array<{ key: StyleIntentKey; re: RegExp }> = [
  { key: 'default', re: /(退出|关闭|取消)(安静|话痨|搞笑|幽默)(模式|风格|小可)/ },
  { key: 'default', re: /默认(模式|风格|小可)|(标准|正常)(模式|风格)|普通模式/ },
  { key: 'quiet', re: /安静(模式|风格|小可)/ },
  { key: 'chatty', re: /话痨(模式|风格|小可)/ },
  { key: 'funny', re: /搞笑(模式|风格|小可)|幽默(模式|风格)/ },
  {
    key: 'quiet',
    re: /(别说那么多|别说这么多|不要说那么多|不要说这么多|别那么啰嗦|别这么啰嗦|别啰嗦|话太多了|话太多|说得太多|说的太多|太啰嗦|太能说了|少说一点|少说点|少说两句|说少一点|说少点|少讲一点|少讲点|简短一点|简短点|说短一点|说短点|安静一点|安静点|别一直说|不要一直说|话少一点|话少点|话少些|少说话|说话少一点|说话少点)/,
  },
  {
    key: 'chatty',
    re: /(多说一点|多说点|多说两句|多聊一点|多聊点|多聊两句|多讲一点|多讲点|说多一点|说多点|话多一点|话多点|话多些|多说些|多说话|说话多一点|说话多点|别那么闷|别这么闷|不要那么闷|多陪我聊聊|多陪我聊)/,
  },
  {
    key: 'funny',
    re: /(搞笑一点|搞笑点|幽默一点|幽默点|活泼一点|活泼点|好玩一点|好玩点|有趣一点|有趣点|逗一点|逗点|皮一点|皮点|开心一点|开心点)/,
  },
  {
    key: 'default',
    re: /(恢复原来|恢复正常(模式|风格)?|恢复默认(模式|风格|小可)?|变回原来|变回来|像以前那样|像原来那样|别搞笑了|不要搞笑了|别闹了|正常一点|正常点|好好说话|认真一点说|认真点说)/,
  },
];

// 请求习语（「能不能/可不可以/好不好」）不是否定，先剥掉再判否定，否则「你能不能简短点」会被「不」误杀
const REQUEST_IDIOM_RE = /(能不能|可不可以|可以不可以|行不行|好不好|要不要|能否)/g;

const QUESTION_RE = /什么是|是什么|什么意思|啥意思|有什么区别|哪个模式|什么模式/;
const ACTION_RE = /切换到|切换为|切换成|切换|变成|换成|开启|进入|打开|调成|调到|设为|设置为|设置成|改成|改为|用|恢复到|恢复为|变回/g;

export function isPureStyleCommand(userText: string, hit: StyleIntentHit): boolean {
  return normalizeForIntent(userText)
    .replace(REQUEST_IDIOM_RE, '')
    .replace(hit.matched, '')
    .replace(ACTION_RE, '')
    .replace(/小可|你好|请|帮我|给我|麻烦你|麻烦|把你|你|从现在开始|现在|以后|吧|呀|啊|呢|哦|啦|嘛|呗|好吗|行吗|可以吗|谢谢/g, '') === '';
}

/** S1 快路识别（纯函数）。返回 null = 不由快路处置（可能没有诉求，也可能含糊留给 S2）。 */
export function detectStyleIntent(text: string): StyleIntentHit | null {
  const norm = normalizeForIntent(text ?? '').replace(REQUEST_IDIOM_RE, '');
  if (!norm) return null;
  if (THIRD_PARTY_RE.test(norm) || QUESTION_RE.test(norm)) return null;
  let best: { key: StyleIntentKey; matched: string; index: number } | null = null;
  for (const { key, re } of PHRASES) {
    const m = re.exec(norm);
    if (!m) continue;
    if (best === null || m.index < best.index) best = { key, matched: m[0], index: m.index };
  }
  if (!best) return null;
  // 动作前缀不占否定窗口，例如「不要切换到安静模式」。
  const before = norm.slice(0, best.index).replace(ACTION_RE, '').slice(-4);
  if (NEGATION_RE.test(before)) return null;
  return { key: best.key, matched: best.matched, lane: 'S1' };
}

// ── 防抖状态（进程内即可：重启清零只会放宽一次，不会误拦）──
const lastSwitchAt = new Map<string, number>();
const dailyCount = new Map<string, { day: string; n: number }>();
export function _resetVoiceStyleState(): void {
  lastSwitchAt.clear();
  dailyCount.clear();
}
function shanghaiDay(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

const MODE_NAMES: Record<StyleIntentKey, string> = {
  quiet: '安静模式', chatty: '话痨模式', funny: '搞笑模式', default: '默认模式',
};

function switchesToday(accountId: string, day: string): number {
  const count = dailyCount.get(accountId);
  return count?.day === day ? count.n : 0;
}

/** 投机和正式请求共用判定，预览不写模板、账本或防抖计数。 */
export function previewVoiceStyle(
  accountId: string,
  { key }: StyleIntentHit,
  mode: StyleVoiceMode = styleVoiceMode(),
  now: number = Date.now(),
): ApplyResult {
  if (mode === 'off') return { outcome: 'noop', key, reason: 'mode_off' };
  if (mode === 'observe') return { outcome: 'observed', key };
  const name = MODE_NAMES[key];
  if ((traitStore.getTemplate(accountId) ?? 'default') === key) {
    return { outcome: 'suppressed', key, reason: 'same_template', reply: `当前已经是${name}啦。` };
  }
  const limits = voiceStyleLimits();
  const last = lastSwitchAt.get(accountId);
  if (last !== undefined && now - last < limits.cooldownMs) {
    return { outcome: 'suppressed', key, reason: 'cooldown' };
  }
  if (switchesToday(accountId, shanghaiDay(now)) >= limits.dailyMax) {
    return { outcome: 'suppressed', key, reason: 'daily_cap' };
  }
  return { outcome: 'wouldExecute', key, reply: `已切换为${name}。` };
}

export function applyVoiceStyle(
  accountId: string,
  hit: StyleIntentHit,
  quote: string,
  mode: StyleVoiceMode = styleVoiceMode(),
  now: number = Date.now(),
): ApplyResult {
  const result = previewVoiceStyle(accountId, hit, mode, now);
  if (result.outcome === 'noop') return result;
  const tag = `account=${accountId} lane=${hit.lane} key=${hit.key} matched_len=${hit.matched.length} quote_len=${quote.length}`;
  if (result.outcome !== 'wouldExecute') {
    console.log(`[style-intent] ${result.outcome} ${tag} reason=${result.reason ?? mode}`);
    return result;
  }
  traitStore.setTemplate(accountId, hit.key, { source: 'voice', quote });
  const day = shanghaiDay(now);
  const n = switchesToday(accountId, day) + 1;
  lastSwitchAt.set(accountId, now);
  dailyCount.set(accountId, { day, n });
  console.log(`[style-intent] executed ${tag} daily_n=${n}`);
  return { ...result, outcome: 'executed' };
}
