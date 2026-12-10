import { DatabaseSync } from 'node:sqlite';
import { detectStyleIntent } from './p003/style-intent.js';
import { getStyleTemplate, type StyleTemplateKey } from './p003/style-template.js';
import { traitStore } from './p003/trait-store.js';

export type Style = StyleTemplateKey | 'default';
export type SpeechRate = 'slow' | 'normal' | 'fast';
export type MotionIntensity = 'subtle' | 'normal' | 'expressive';
export type DeliveryProfile = {
  scope: 'once' | 'long_term';
  style: Style;
  sentenceLimit: 0 | 1 | 2;
  speechRate: SpeechRate;
  motionIntensity: MotionIntensity;
  preserveAvatarTheme: true;
};

type Turn = {role: string; content: string};
type Instruction = {
  key?: Style;
  sentenceLimit?: 1 | 2;
  speechRate?: SpeechRate;
  motionIntensity?: MotionIntensity;
  temporary: boolean;
  request: string;
};
export type Resolution = {
  key?: Style;
  sentenceLimit?: 1 | 2;
  speechRate?: SpeechRate;
  motionIntensity?: MotionIntensity;
  temporary: boolean;
  request: string;
  policyLine: string;
  reply?: string;
  consume?: () => void;
};
type RoomStyle = {
  pending?: Style;
  used?: Style;
  sentenceLimit?: 1 | 2;
  pendingSpeechRate?: SpeechRate;
  usedSpeechRate?: SpeechRate;
  pendingMotion?: MotionIntensity;
  usedMotion?: MotionIntensity;
};
const rooms = new Map<string,RoomStyle>();
function remember(room: string, slot: RoomStyle) {
  rooms.delete(room);
  if (rooms.size >= 128) rooms.delete(rooms.keys().next().value!);
  rooms.set(room,slot);
}

let deliveryDbPath = '';
let deliveryDb: DatabaseSync | null = null;
function getDeliveryDb(): DatabaseSync | null {
  const target = process.env.PROFILE_DB_PATH?.trim() || '';
  if (!target) return null;
  if (deliveryDb && deliveryDbPath === target) return deliveryDb;
  try { deliveryDb?.close(); } catch { /* ignore */ }
  deliveryDb = new DatabaseSync(target);
  deliveryDbPath = target;
  deliveryDb.exec(`CREATE TABLE IF NOT EXISTS personal_delivery_settings(
    account_id TEXT PRIMARY KEY,
    speech_rate TEXT NOT NULL DEFAULT 'normal',
    motion_intensity TEXT NOT NULL DEFAULT 'normal',
    updated_at INTEGER NOT NULL
  )`);
  return deliveryDb;
}

export function getPersistedDelivery(account: string): {speechRate: SpeechRate; motionIntensity: MotionIntensity} {
  const db = getDeliveryDb();
  if (!db) return {speechRate:'normal', motionIntensity:'normal'};
  const row = db.prepare('SELECT speech_rate, motion_intensity FROM personal_delivery_settings WHERE account_id=?').get(account) as
    {speech_rate?: string; motion_intensity?: string} | undefined;
  const speechRate: SpeechRate = row?.speech_rate === 'slow' || row?.speech_rate === 'fast' ? row.speech_rate : 'normal';
  const motionIntensity: MotionIntensity = row?.motion_intensity === 'subtle' || row?.motion_intensity === 'expressive' ? row.motion_intensity : 'normal';
  return {speechRate, motionIntensity};
}

function savePersistedDelivery(account: string, speechRate: SpeechRate, motionIntensity: MotionIntensity): void {
  const db = getDeliveryDb();
  if (!db) return;
  db.prepare(`INSERT INTO personal_delivery_settings(account_id,speech_rate,motion_intensity,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(account_id) DO UPDATE SET speech_rate=excluded.speech_rate,motion_intensity=excluded.motion_intensity,updated_at=excluded.updated_at`)
    .run(account, speechRate, motionIntensity, Date.now());
}

/** Clear pending or active one-off room delivery overrides (e.g., on user interruption). */
export function clearPendingStyle(account: string, room?: string): void {
  if (!room) return;
  rooms.delete(account + '/' + room);
}

const once = /^(?:仅限|仅仅|只是|仅|只|就)?(?:这一次|这一回|这次|这一轮|这轮|这回|这一句|这句|这条|这个问题|这道题|这段回答|这次回答)/u;
const longTerm = /^(?:从今(?:天|儿)?起|从今(?:天|儿)?开始|从现在(?:起|开始)|今后|此后|以后|往后|接下来每次|之后每次|每次|每回|总是|长期|一直)/u;
const switchTo = /^(?:切换(?:到|成|为)?|切到|切成|换成|换个|换回|调成|改成|改得|设成|设为|设置成|设置为)/u;
const discourse = /^(?:小可|(?:请)?记住|麻烦你?|请你?|我希望你?|我想让你|咱们聊天(?:时|的时候)?|和我聊天(?:时|的时候)?|你的?|咱们|可以|能不能|能否|可不可以|还是|都|就|要|先|用|把|让|按|语气|语调|风格|说话(?:时|的时候)?|说得|聊天(?:时|的时候)?|表达(?:得|的)?|回答(?:得|的|我|问题)?|回复(?:得|的|我)?|尽量|保持)/u;
const ending = /^(?:的(?:方式|语气|风格)|地|的?模式|风格|的?语气|(?:来)?(?:回复|回答)(?:我)?|跟我聊天|和我聊天|来说(?:话)?|说话|就(?:可以|行|好)|就够了|可以了|好了|吧|呀|哈|好不好|行不行|可以吗|啊|些|一点|一些|点)+/u;
const inlineQuestion = /^(?:告诉我|帮我|给我|我想知道|带我|解释|介绍|讲|说说|聊聊|写|念|分析|举个|请问|为什么|为何|什么|怎么|谁|今天|明天|现在|查|搜|请|回答)|(?:怎么样|是怎么回事|几号|几点|有多[高长大])$/u;
const carry = /^(?:以后|往后|今后|从现在起)(?:都|一直|就|也|请|按|像|照|保持|采用|用)*(?:(?:刚才|刚刚|上一次|上一轮|上次)(?:的)?(?:那样|那种|这样|那么)?|这么|这样|那样|这种|这个)(?:的?(?:说话风格|风格|方式|语气)|说话|回答|聊天|说|来|吧|即可|就好|就行)*$/u;
const alias: [Style, RegExp][] = [
  ['quiet', /^(?:直奔主题|直说重点|只说重点|直接说重点|言简意赅|简洁明了|简(?:洁|短|练)(?:一些|一点|点|些)?|简明扼要|惜字如金|长话短说|(?:只用|只说|只需|控制在|用)?(?:一两句(?:话)?|一句话|两句话)(?:内|就)?(?:说完|说清楚|说清|讲完|回答|回复)?)/u],
  ['chatty', /^(?:健谈(?:一些|一点|点|些)?|多聊聊|聊(?:详细|细致)(?:一点|一些|点|些)?|详细(?:一些|一点|点|些)|展开(?:一些|一点|点|些)|话痨)/u],
  ['funny', /^(?:更?幽默(?:一些|一点|点|些)?|轻松幽默|诙谐(?:一些|一点|点|些)?|风趣(?:一些|一点|点|些)?|搞笑(?:一些|一点|点|些)?)/u],
  ['default', /^(?:默认(?:小可)?|默认的?|平常的|正常的|原来的)(?=风格|模式|语气|方式|说话|回答|回复|$)/u],
];
const speechRatePatterns: [SpeechRate, RegExp][] = [
  ['slow', /^(?:语速(?:放)?慢(?:一点|一些|点|些)?|(?:说|讲|读)(?:得)?慢(?:一点|一些|点|些)?|放慢(?:一点|一些|点|些)?(?:语速)?|慢(?:一点|一些|点|些)(?:说|讲|读)?)$/u],
  ['fast', /^(?:语速(?:加)?快(?:一点|一些|点|些)?|(?:说|讲|读)(?:得)?快(?:一点|一些|点|些)?|加快(?:一点|一些|点|些)?(?:语速)?|快(?:一点|一些|点|些)(?:说|讲|读)?)$/u],
  ['normal', /^(?:语速(?:恢复)?正常|正常语速)$/u],
];
const motionPatterns: [MotionIntensity, RegExp][] = [
  ['subtle', /^(?:(?:表情|动作|动效)(?:也)?(?:收|克制|小|轻|少|稳|收敛)(?:一点|一些|点|些)?|别太夸张|少点动作)$/u],
  ['expressive', /^(?:(?:表情|动作|动效)(?:也)?(?:丰富|大|活泼|生动|夸张)(?:一点|一些|点|些)?)$/u],
  ['normal', /^(?:(?:表情|动作|动效)(?:恢复)?正常|正常表情|正常动作)$/u],
];
const names: Record<Style,string> = {quiet:'简短些',chatty:'多展开一点',funny:'幽默些',default:'用平常的语气'};

function matchRate(rest: string): SpeechRate | undefined {
  for (const [rate, re] of speechRatePatterns) if (re.test(rest)) return rate;
  return undefined;
}
function matchMotion(rest: string): MotionIntensity | undefined {
  for (const [motion, re] of motionPatterns) if (re.test(rest)) return motion;
  return undefined;
}

function parse(text: string): Instruction | undefined {
  if (!text || text.length > 2000 || /[“「『"][^”」』"]*(?:简短|简洁|幽默|直奔主题|多聊|搞笑|慢一点|表情收一点)[^”」』"]*[”」』"]/u.test(text)) return;
  let normalized = text.normalize('NFKC');
  // ASR may join the subject to a trailing instruction: “介绍一下你自己简短点”.
  const tail = /(?:只这一次|这次)?(?:请你?|麻烦你)?(?:用|只用|请用)?(?:一两句(?:话)?|一句话|两句话)(?:内|就)?(?:讲清楚|说清楚|讲完|说完|回答|概括)?(?:就行|就好)?[呀吧啊。!?？!]*$|(?:请你?|麻烦你)?(?:回答|回复|说)?(?:简短|简洁|简明|说短)(?:一点|一些|些|点)(?:就行|就好|就可以)?[呀吧啊。!?？!]*$/u.exec(normalized);
  if (tail?.index) {
    const before = normalized.slice(0,tail.index);
    if (!/[，,。!?？！、;；]$/u.test(before) && !/(?:不想|别|不用|不要|不需要|不能|不该|没有)(?:你|再)?$/u.test(before)
      && (inlineQuestion.test(before) || /(?:怎么样|为什么|怎么|怎样|是什么|如何|什么|多少|几点|几度)/u.test(before))) {
      normalized = before + '，' + tail[0];
    }
  }
  const parts = normalized.split(/(?<=[,，。！？!？?;；、\n])/u);
  const remaining: string[] = [];
  let key: Style | undefined, temporary = false, lasting = false, carryPrevious = false;
  let speechRate: SpeechRate | undefined, motionIntensity: MotionIntensity | undefined;
  let prefix: string[] = [];
  // Scope and style may straddle an ASR comma: “以后，咱们直奔主题，一两句就行”。
  for (const original of parts) {
    const phrase = original.replace(/[\s,，。！？!?;；、]+/gu, '');
    if (!phrase) continue;
    if (/^(?:明天|以后|下次)照常$/u.test(phrase)) {
      temporary = true; prefix = []; continue;
    }
    if (carry.test(phrase)) {
      carryPrevious = true; lasting = true; prefix = []; continue;
    }
    let rest = phrase, thisOnce = false, thisLasting = false;
    while (rest) {
      const o = once.exec(rest), l = longTerm.exec(rest), s = switchTo.exec(rest);
      const pre = o ?? l ?? s ?? discourse.exec(rest);
      if (!pre) break;
      thisOnce ||= !!o;
      thisLasting ||= !!l || !!s;
      rest = rest.slice(pre[0].length);
    }
    if (!rest && (thisOnce || thisLasting)) {
      prefix.push(original); temporary ||= thisOnce; lasting ||= thisLasting; continue;
    }
    const rate = matchRate(rest);
    if (rate) {
      speechRate = rate; temporary ||= thisOnce; lasting ||= thisLasting; prefix = []; continue;
    }
    const motion = matchMotion(rest);
    if (motion) {
      motionIntensity = motion; temporary ||= thisOnce; lasting ||= thisLasting; prefix = []; continue;
    }
    const hit = detectStyleIntent(rest);
    const extra = alias.find(([, r]) => r.test(rest));
    const found = hit && rest.startsWith(hit.matched) ? [hit.key, hit.matched] as const
      : extra ? [extra[0], rest.match(extra[1])![0]] as const : undefined;
    if (found) {
      let tailPart = rest.slice(found[1].length).replace(ending, '');
      // Inline content following an instruction must survive, including “一句话告诉我今天几号”.
      if (tailPart && !inlineQuestion.test(tailPart) && !/(?:为什么|怎么样|怎么|怎样|是什么|如何|多少|几点|几度|会不会|能不能)/u.test(tailPart)) {
        remaining.push(...prefix,original); prefix = []; continue;
      }
      tailPart = tailPart.replace(/^(?:告诉我|请问)/u, '');
      if (tailPart) remaining.push(tailPart + (original.match(/[。！？!?]$/u)?.[0] ?? ''));
      key = found[0]; temporary ||= thisOnce; lasting ||= thisLasting || (key === 'default' && /^(?:恢复|切回|换回)/u.test(rest)); prefix = []; continue;
    }
    remaining.push(...prefix,original); prefix = [];
  }
  if (!key && !carryPrevious && !speechRate && !motionIntensity) return;
  const request = remaining.concat(prefix).join('').trim().replace(/^[,，;；\s]+|[,，;；\s]+$/gu,'');
  return {
    key,
    speechRate,
    motionIntensity,
    temporary: temporary || !lasting,
    request,
    sentenceLimit: key === 'quiet' && /一句话/u.test(normalized) ? 1 : undefined,
  };
}

/** Keep the actual content question and answer, excluding expired style instructions from the next turn. */
export function styleHistory<T extends Turn>(turns: readonly T[]): T[] {
  const result: T[] = [];
  let skipAcknowledgement = false;
  for (const turn of turns) {
    if (turn.role === 'user') {
      const instruction = parse(turn.content);
      skipAcknowledgement = !!instruction && !instruction.request;
      if (!skipAcknowledgement) result.push(instruction ? {...turn,content:instruction.request} : turn);
    } else if (turn.role !== 'assistant' || !skipAcknowledgement) {
      result.push(turn);
    }
  }
  return result;
}

function policy(key: Style | undefined, temporary: boolean, speechRate?: SpeechRate, motionIntensity?: MotionIntensity): string {
  const scope = temporary ? '仅限本次回答' : '这是已保存的长期设置';
  const rules: string[] = [];
  if (key) rules.push(key === 'default' ? '用自然、温暖、平衡的中文口语。' : getStyleTemplate(key)!.styleRule);
  if (speechRate === 'slow') rules.push('语速放慢，语句更从容清晰。');
  else if (speechRate === 'fast') rules.push('节奏利落明快。');
  if (motionIntensity === 'subtle') rules.push('语气克制平稳，不夸张。');
  else if (motionIntensity === 'expressive') rules.push('语气更生动活泼。');
  return `本轮表达要求（${scope}）优先于以往的表达模板和话语量倾向。${rules.join('')}直接回答本轮的具体问题。`;
}

export const isDiagnosticRoom = (room:string) => /^admin-diagnostic-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(room);

export function resolvePersonalStyle(account: string, user: string, store: boolean, history: readonly Turn[], room?: string): Resolution | undefined {
  const id = room && (store || isDiagnosticRoom(room)) ? account + '/' + room : undefined;
  const slot = id ? rooms.get(id) : undefined;
  const instruction = parse(user);
  if (!instruction) {
    const unhandled = /^(?:小可[，,、 ]*)?(?:我希望你?|请你?)?(?:以后|今后|往后|从现在起|从现在开始)(?:你|都|要|请|希望你|能不能|尽量)*(?:回答|回复|讲话|说话|语气|风格)(?:可以|得|要|再|更)?(?:温柔|严肃|正式|专业|稳重|委婉|俏皮|冷淡|热情)(?:一点|一些|些|点)?[呀啊吧吗。！？，!?,\s]*$/u.test(user);
    if (unhandled) return {temporary:true,request:'',policyLine:'',reply:'我可以长期设为简短、健谈、幽默或默认。你想用哪一种？'};
    if (!id || (!slot?.pending && !slot?.pendingSpeechRate && !slot?.pendingMotion)) {
      if (id) rooms.delete(id);
      return;
    }
    const key = slot.pending;
    const speechRate = slot.pendingSpeechRate;
    const motionIntensity = slot.pendingMotion;
    return {
      key,
      sentenceLimit: slot.sentenceLimit,
      speechRate,
      motionIntensity,
      temporary: true,
      request: user,
      policyLine: policy(key, true, speechRate, motionIntensity),
      consume() {
        // A tool or a cancelled reply must not spend the pending conversational answer.
        if (rooms.get(id) === slot) {
          rooms.set(id,{
            used: key,
            sentenceLimit: slot.sentenceLimit,
            usedSpeechRate: speechRate,
            usedMotion: motionIntensity,
          });
        }
      },
    };
  }
  const {request} = instruction;
  const lastUser = history.findLast(turn => turn.role === 'user');
  const lastParsed = lastUser ? parse(lastUser.content) : undefined;
  const key = instruction.key ?? slot?.pending ?? slot?.used ?? lastParsed?.key;
  const speechRate = instruction.speechRate ?? (instruction.key === 'default' && !instruction.temporary ? 'normal' : undefined) ?? slot?.pendingSpeechRate ?? slot?.usedSpeechRate ?? lastParsed?.speechRate;
  const motionIntensity = instruction.motionIntensity ?? (instruction.key === 'default' && !instruction.temporary ? 'normal' : undefined) ?? slot?.pendingMotion ?? slot?.usedMotion ?? lastParsed?.motionIntensity;
  if (!key && !speechRate && !motionIntensity) {
    return {temporary:true, request, policyLine:'', reply:'你想让我以后怎么说？可以简短些、多聊些，或者幽默些。'};
  }
  const temporary = instruction.temporary || !store;
  if (!temporary) {
    if (key && (traitStore.getTemplate(account) ?? 'default') !== key) {
      try {
        traitStore.setTemplate(account, key, {source:'voice', quote:user});
        if ((traitStore.getTemplate(account) ?? 'default') !== key) throw new Error('style_readback');
      } catch {
        return {key, temporary:true, request, policyLine:'', reply:'刚才没能保存说话风格。'};
      }
    }
    if (speechRate || motionIntensity || key === 'default') {
      const current = getPersistedDelivery(account);
      const nextRate = speechRate ?? (key === 'default' ? 'normal' : current.speechRate);
      const nextMotion = motionIntensity ?? (key === 'default' ? 'normal' : current.motionIntensity);
      savePersistedDelivery(account, nextRate, nextMotion);
    }
  }
  if (id) {
    if (temporary && !request) {
      remember(id,{
        pending: key,
        sentenceLimit: instruction.sentenceLimit,
        pendingSpeechRate: speechRate,
        pendingMotion: motionIntensity,
      });
    } else if (temporary) {
      remember(id,{used: key, usedSpeechRate: speechRate, usedMotion: motionIntensity});
    } else {
      rooms.delete(id);
    }
  }
  const descParts: string[] = [];
  if (key) descParts.push(names[key]);
  if (speechRate === 'slow') descParts.push('说慢一点');
  else if (speechRate === 'fast') descParts.push('说快一点');
  if (motionIntensity === 'subtle') descParts.push('表情收一点');
  else if (motionIntensity === 'expressive') descParts.push('表情丰富一点');
  const desc = descParts.join('、') || '按你的要求调整';
  const reply = request ? undefined : !store
    ? '临时对话只对当前回答生效，把风格要求和问题放在同一句就可以。'
    : temporary && id ? `好，下一问我${desc}。` : `好，${temporary ? '这次' : '以后'}我${desc}。`;
  return {
    key,
    temporary,
    request,
    sentenceLimit: instruction.sentenceLimit,
    speechRate,
    motionIntensity,
    policyLine: policy(key, temporary, speechRate, motionIntensity),
    reply,
  };
}

/** Build the effective TTS/avatar delivery profile for this turn, preserving the owner's chosen avatar & color. */
export function resolveDeliveryProfile(account: string, store: boolean, style: Resolution | undefined, sentenceLimit: 0 | 1 | 2): DeliveryProfile {
  const persistedStyle = (store ? traitStore.getTemplate(account) : undefined) as Style | undefined;
  const persisted = store ? getPersistedDelivery(account) : {speechRate:'normal' as SpeechRate, motionIntensity:'normal' as MotionIntensity};
  const isOnce = Boolean(style?.temporary && (style.key || style.speechRate || style.motionIntensity || style.sentenceLimit));
  return {
    scope: isOnce ? 'once' : 'long_term',
    style: style?.key ?? persistedStyle ?? 'default',
    sentenceLimit,
    speechRate: style?.speechRate ?? persisted.speechRate,
    motionIntensity: style?.motionIntensity ?? persisted.motionIntensity,
    preserveAvatarTheme: true,
  };
}

/** The limit is selected once per turn, before speech or a progress cue is emitted. */
export function briefReplyLimit(account: string, request: string, store: boolean, style?: Resolution): 0|1|2 {
  const key = style?.key ?? (store ? traitStore.getTemplate(account) : undefined);
  if (key !== 'quiet') return 0;
  const explicitBrief = style?.key === 'quiet' && !style.consume;
  const declineDetail = /(?:不需要|不要|不用|不必|无需|别)(?:说得|讲得)?(?:那么|太)?(?:详细|展开|长篇)/u.test(request);
  const wantsDetail = /(?:详细|仔细|完整)(?:地)?(?:给我|帮我|跟我|和我)(?:说|聊|讲|介绍|解释|分析|写|念)|完整的(?:睡前|童话|冒险|科幻)?故事|(?:展开(?:说|讲|解释|一点|些)|详细(?:地|说|讲|介绍|解释|描述|一点|一些|回答|分析)|具体展开|从头到尾|完整(?:地)?(?:讲|说|写|念)|长一点|长一些|多讲一点|多说一点|仔细分析|深入分析|(?:写|讲|念)(?:一?[个则篇首段]|一个完整的)?(?:故事|诗|儿歌|长文))/u.test(request);
  const explicitDetail = /详细|展开|完整|仔细|深入|从头到尾|长一点|长一些|多讲一点|多说一点/u.test(request);
  if (!explicitBrief && wantsDetail && !declineDetail && (!style?.consume || explicitDetail)) return 0;
  return style?.sentenceLimit ?? 2;
}
