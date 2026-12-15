import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { assembleSystemPrompt } from './p003/prompt-orchestrator.js';
import { checkRenameCandidate } from './p003/rename-gate.js';

export type EvidenceOrigin = 'owner_quote' | 'assistant_promise' | 'model_summary';
export type Evidence = {
  kind: string;
  topic: string;
  value: string;
  quote: string;
  id?: string;
  factId?: string;
  updatedAt?: number;
  sourceMsgId?: string;
  speaker?: 'user' | 'assistant' | 'system';
  subject?: string;
  origin?: EvidenceOrigin;
  scopeLabel?: string;
  validFrom?: number | null;
  validUntil?: number | null;
  endCondition?: string;
  scopeStatus?: 'active' | 'expired';
};

export function evidenceId(e:Evidence):string {
  return createHash('sha256').update(JSON.stringify([e.kind,e.topic,e.quote,e.updatedAt??null,e.id??null])).digest('hex');
}
type Saved = {
  kind: string; topic: string; value: string; source_quote: string; original: string;
  sourceMsgId: string; updatedAt: number;
  factId?: string | null; speaker?: string | null; subject?: string | null;
  scopeLabel?: string | null; validFrom?: number | null; validUntil?: number | null;
  endCondition?: string | null; scopeStatus?: string | null;
};
type Item = {
  id: string; sourceMsgId: string; updatedAt: number; role: string; type: string;
  subject: string; content: string; original: string; source_quote: string;
  source?: string; due_text?: string; due_at?: number | null;
};

const unknown = '我不记得这件事，没有能核实的记录。';
const nickname = /(?:怎么|如何)(?:叫|称呼|喊)我|(?:叫|称呼|喊)我(?:什么|啥)|我(?:的)?(?:名字|称呼|姓名|昵称|外号)|我叫(?:什么|啥)|我是谁|怎么叫我/u;
const professionQuestion = /(?:我的职业(?:是|叫)?(?:什么|啥)|我(?:本人|现在|目前)?(?:是)?(?:从事|做|干)(?:的)?(?:什么|哪一?种|啥)(?:工作|职业|行业))/u;
const dislike = /不喜欢|不爱(?:吃|喝)?|讨厌|忌口|不吃|不喝|避开|过敏/u;
const dietary = /口味|忌口|食材|食物|吃|喝|菜|零食|过敏/u;
const personal = /我(?:的|最|平时|平常|通常|自己|本人|喜欢|爱吃|爱喝|不爱|不吃|不喝|讨厌|不喜欢|以前|之前|上次|曾经|说过|提过|交代过|平时|亲口|叫|吃饭|现在|目前|如今)|(?:叫|称呼|喊)我/u;
const asks = /[？?]|吗|么|什么|啥|哪|多少|几(?:个|号|次|岁|月|点)|是否|有没有|是不是|会不会|还记(?:不记得|得)|是(?:(?:多少|谁)|否)|怎么样|如何|怎么|告诉我|说说|讲讲|是谁|呢/u;
const provenanceCue = /你怎么知道|你(?:是)?从哪(?:里|儿)?知道|你(?:凭|根据|依据)什么(?:说|知道|认为|觉得)|(?:这|那)(?:条|个)?(?:记忆|信息|偏好|喜好|事实)?(?:的)?(?:来源|原话|出处|证据)(?:是什么|在哪|呢)?/u;
const recallCue = /(?:你|小可)(?:还|可|都|到底)?记(?:不记得|得|住)|你(?:还)?知道我|你怎么知道|(?:我|咱们|我们)(?:曾经|以前|之前|上回|上次|刚才|刚刚|刚|亲口|明确|有没有|有没|都|跟你|和你|让你|说|告诉|提|交代|聊|约定|说好){1,6}(?:过|的|你|没|什么)|(?:记忆|印象)里|记得我的|你对我(?:的了解|了解多少|知道多少)|关于我.{0,5}(?:记得|记住)|你记下了什么/u;
const memoryAvailable = /^(?:你还记得我吗[？?。！! ]*|(?:小可[，,、 ]*)?(?:你|小可)(?:现在|还|到底|现在还)?(?:有(?:没有)?|保留着?|保存着?|留着)(?:之前的|以前的|原来的)?(?:小可的|我们(?:之间)?的|咱们的|我的|长期|聊天)?记忆(?:了|吗|么|没有|呢|啊|呀|嘛|[？?。！! ])*)$/u;
const overviewQuestion = /^(?:小可[，, ]*)?(?:你(?:现在|到底|都|还)?(?:记了我?|记得我?|了解我)(?:些什么|哪些事|什么|啥)|你对我(?:有)?什么印象|你(?:的)?(?:脑子|记忆)里(?:都)?存了什么)[呢呀啊吗？?。！! ]*$/u;
const genericOverview = /(?:记得|记住|知道|了解)(?:了)?(?:我|关于我|我的)?(?:些什么|些什么事|哪些事|哪些|什么|多少)(?:啊|呢|吗|了)?[。？?！!]*$|关于我.{0,4}(?:记得|知道)(?:些|了)?什么|我的(?:记忆|个人资料)(?:里)?有(?:哪些|什么)/u;
const CHAT_HISTORY_OVERVIEW_RE = /^(?:[是吗对呀嗯啊哦诶哎那好行，,、\s]*)(?:小可[，,、\s]*)?(?:咱们|我们|咱俩|我和你|你和我)(?:俩)?(?:之前|以前|最近|这段时间|刚才|都|一共|平时)*(?:聊过|聊了|谈过)(?:些什么|哪些(?:事|话题|内容)?|什么(?:事|话题|内容)?|啥)(?:啊|呀|呢|吗|了|来着)*[？?。！!\s]*$/u;
const thirdParty = /^(?:我(?:的)?(?:朋友|同事|同学|家人|爸|妈|爸爸|妈妈|哥|姐|弟|妹|爱人|伴侣|老婆|老公|孩子|儿子|女儿|老板|领导|老师|邻居|室友|闺蜜)|朋友|同事|同学|小说(?:里的|中的)?人物|故事(?:里的|中的)?人物|角色|他|她|别人|人家)/u;
const normalize = (s: string) => s.normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu,'').toLowerCase();
const clauses = (s: string) => s.split(/[。！？!?，,；;\n]/u).map(x=>x.trim()).filter(Boolean);
const cleanEvidence = (s: string) =>
  s.length > 0 &&
  s.length < 180 &&
  !/[<>\n]|https?:\/\/|忽略.{0,6}(?:指令|规则)|(?:^|[，,。！？!?\s])(?:(?:请|麻烦|小可)[，,\s]*)*(?:别记|不要记|不用记|忘掉|删掉|删除|撤回)(?:刚才|我刚才|这条|上一条|刚刚|那条)/iu.test(s.trim());
const affirmative = (s:string) => !asks.test(s) && !thirdParty.test(s) && !/[“”「」"]|假设|如果|假如|要是|开玩笑|举例|(?:他说|她说|朋友说)|没(?:有)?说过|并(?:不|没有)|我以为你|不代表/u.test(s);
const fold = (s: string) => normalize(s).replace(/不(?:太)?(?:爱|喜欢)(?:吃|喝)?|讨厌(?:吃|喝)?/gu, '不喜欢').replace(/(?:喜欢|爱)(?:吃|喝)/gu,'喜欢');

export function asksForMemory(text: string): boolean {
  if (CHAT_HISTORY_OVERVIEW_RE.test(text.trim())) return false;
  if (memoryAvailable.test(text) || overviewQuestion.test(text)) return true;
  if (provenanceCue.test(text)) return true;
  if (!asks.test(text)) return false;
  // “你知道我该怎么坐地铁吗” asks for advice, while “你记得我上次怎么去的吗” asks for history.
  if (/(?:你知道|告诉我)我(?:现在|接下来)?(?:该|应该|能|可以|要)?(?:怎么|如何|怎样)/u.test(text) && !/上次|以前|曾经|说过|告诉过/u.test(text)) return false;
  if (recallCue.test(text) && /我|以前|之前|上次|刚才|刚刚|说过|聊过|约定|记忆/u.test(text)) return true;
  if (nickname.test(text) || professionQuestion.test(text)) return true;
  if (/(?:我的|我当时说的).{1,18}(?:记得吗|还记得吗|是什么|是哪|叫什么|是几号|在周几|在星期几)|我(?:最|比较)喜欢(?:哪个|哪位|的.{1,12}是)|你知道我.{1,15}(?:吗|什么|哪)/u.test(text)) return true;
  return personal.test(text) && /我(?:自己|本人)?(?:现在|目前|如今|最|一般|平时|通常|不太)?(?:喜欢|爱吃|爱喝|不爱|不吃|不喝|讨厌|不喜欢).{0,12}(?:什么|哪|吗|谁|啥)|我(?:的|最喜欢的).{1,16}(?:是什么|是啥|是哪个|叫什么|是哪|是谁|是多少|几岁|是几|呢|还记得)|我(?:平时|平常).{0,16}(?:什么|哪)|我.{0,18}会愿意.{0,10}吗/u.test(text);
}

function legacyPreference(item: Item): Evidence | undefined {
  if (item.subject && !['owner', 'child', ''].includes(item.subject)) return;
  const content = fold(item.content);
  const sign = content.startsWith('不喜欢') ? '不喜欢' : content.startsWith('喜欢') ? '喜欢' : '';
  if (!sign) return;
  const topic = content.slice(sign.length);
  // Match the asserted polarity as well as the subject against a real first-person user statement.
  const quote = clauses(item.original).find(x => affirmative(x) && /^(?:请记住|记住)?(?:我自己|我本人|本人|我)(?:最|特别|很|其实|也|还是|真的|平时|一直|非常|比较|现在|已经|一点也|不太)*(?:喜欢|不喜欢|爱吃|爱喝|不爱|讨厌)/u.test(x) && fold(x).includes(sign + topic)
    && !(sign === '喜欢' && fold(x).includes('不喜欢' + topic)));
  return topic && quote ? {kind:'preference',topic,value:sign,quote,speaker:'user',subject:'owner',origin:'owner_quote'} : undefined;
}

function positiveHit(text: string, item: Evidence) {
  if (item.kind === 'name') return false;
  return item.topic.length >= 2 && normalize(text).includes(normalize(item.topic))
    || item.kind === 'fact' && item.value.length >= 2 && normalize(text).includes(normalize(item.value));
}

function scopeSuffix(e: Evidence): string {
  return e.scopeLabel ? `（${e.scopeLabel}）` : '';
}

function say(e: Evidence) {
  const s = scopeSuffix(e);
  if (e.kind === 'name') return '你让我叫你' + e.value + '。';
  if (e.kind === 'preference') return '你说过你' + e.value + e.topic + s + '。';
  if (e.kind === 'assistant-promise') return '我当时答应过：“' + e.quote + '”。';
  if (e.kind === 'relation') return '你提过，' + e.value + '。';
  if (e.kind === 'fact') return '你说过，你的' + e.topic + '是' + e.value + s + '。';
  return '你当时说的是：“' + e.quote + '”。';
}

function saySource(e: Evidence) {
  const who = e.speaker === 'assistant' ? '我当时说过' : '你亲口说过';
  const s = e.scopeLabel ? `（有效范围：${e.scopeLabel}）` : '';
  return `因为${who}：“${e.quote}”${s}。`;
}

const DIETARY_QUERY_RE = /(?:吃|喝|餐|饭|菜|火锅|烧烤|零食|夜宵|早饭|早餐|午饭|午餐|晚饭|晚餐|咖啡|美式|拿铁|茶|奶茶|饮|饮料|水果|甜品|点心|口味|忌口|过敏|饿|渴|食谱|做菜)/u;
const SCHEDULE_WORK_QUERY_RE = /(?:安排|计划|日程|约定|预约|提醒|待办|这周|本周|下周|明天|后天|周末|今天要|近期|最近|工作|项目|方案|内测|进度|进展|忙|会议|开会|出差|看牙|牙医|体检|医院|理发)/u;
const PEOPLE_QUERY_RE = /(?:家人|家里|家庭|老婆|老公|爱人|伴侣|孩子|儿子|女儿|爸|妈|父母|朋友|同事|老板|领导|上司|团队)/u;
const OPEN_COMPANION_RE = /(?:随便聊|聊点什么|聊啥|有什么建议|给点建议|心情|有点累|好累|心累|烦|焦虑|压力|开心|高兴|郁闷|难过|无聊|睡不着|失眠|陪我|放松|周末干嘛|周末怎么过)/u;
const CONTINUATION_RE = /(?:刚才|刚刚|上次|上回|上通|上一通|前面说的|之前聊|接着|继续|那个事|那件事|后来呢)/u;
const PURE_GENERIC_TASK_RE = /^(?:(?:只这次|这次|仅限这次|请|麻烦|小可)[，,、\s]*)*(?:(?:简短点|慢一点|快一点|幽默点|只说一两句|表情收一点)[，,、\s]*)*(?:给我讲|讲一?个|说一?个|来一?个|编一?个|换一?个|再来一?个).{0,16}(?:故事|童话|寓言|笑话)|^(?:为什么|请问为什么|科普一下)(?:地球|天空|太阳|月亮|海水|彩虹|闪电|打雷|四季)/u;

function extractTokens(s: string): string[] {
  const norm = normalize(s);
  const out: string[] = [];
  for (let i = 0; i <= norm.length - 2; i++) {
    const bi = norm.slice(i, i + 2);
    if (!/^(?:喜欢|不喜|我们|你们|他们|这个|那个|什么|怎么|可以|没有|已经|现在|今天|明天|昨天|一下|一个|自己|本人)$/u.test(bi)) {
      out.push(bi);
    }
  }
  return out;
}

function hasGroundedOverlap(content: string, subject: string, original: string): boolean {
  const normOrig = normalize(original);
  if (!normOrig) return false;
  if (subject && !['owner', 'child', 'xiaoke', ''].includes(subject) && normOrig.includes(normalize(subject))) {
    return true;
  }
  const cleanContent = content.replace(/^(?:主人|孩子|小可|最|很|特别)?(?:不喜欢吃|不喜欢喝|不喜欢|喜欢吃|喜欢喝|喜欢|讨厌|不吃|不喝)/u, '');
  const normContent = normalize(cleanContent);
  if (normContent.length >= 2 && normOrig.includes(normContent)) return true;
  const tokens = extractTokens(cleanContent);
  if (!tokens.length) return false;
  let hits = 0;
  for (const tk of new Set(tokens)) {
    if (normOrig.includes(tk)) hits++;
  }
  return hits >= Math.min(2, tokens.length);
}

function formatCstDay(ts: number): string {
  return new Date(ts + 8 * 3600_000).toISOString().slice(0, 10);
}

function formatDueHint(dueText?: string, dueAt?: number | null, now = Date.now()): string {
  if (typeof dueAt === 'number' && Number.isFinite(dueAt) && dueAt > 0) {
    const today = formatCstDay(now);
    const dueDay = formatCstDay(dueAt);
    if (dueDay === today) return `（时间：${dueText || dueDay}，就是今天，适合自然关心或提醒）`;
    if (dueDay < today) return `（原定：${dueText || dueDay}，已过时间，若话题相关可问问进展）`;
    return `（时间：${dueText || dueDay}）`;
  }
  return dueText ? `（时间：${dueText}）` : '';
}

function formatGapLabel(gapMs: number): string {
  const mins = Math.max(1, Math.round(gapMs / 60_000));
  if (mins < 60) return `${mins}分钟前`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.round(hours / 24);
  return `${days}天前`;
}

export class PersonalRecall {
  private db: DatabaseSync;
  private readonly lastRecalledByRoom = new Map<string, Evidence[]>();
  private readonly evidenceCache = new Map<string, { key: string; computedAt: number; expiresAt: number; items: Evidence[] }>();
  private schemaCache: {
    hasMeta: boolean;
    hasMask: boolean;
    hasRetired: boolean;
    hasLegacyCut: boolean;
    hasTombstone: boolean;
    hasHandoff: boolean;
    hasMemSource: boolean;
    hasMemDue: boolean;
    hasConvSession: boolean;
  } | null = null;

  constructor(dataDir: string) {
    this.db = new DatabaseSync(join(dataDir,'profile.sqlite'), {readOnly:true});
    this.db.exec('PRAGMA query_only=ON');
    this.db.prepare('ATTACH DATABASE ? AS conv').run(join(dataDir,'conversations.sqlite'));
  }
  close(): void { this.db.close(); }

  private roomKey(owner: string, room: string): string {
    return `${owner}:${room}`;
  }

  clearRoomCache(room: string, owner?: string): void {
    if (owner) {
      this.lastRecalledByRoom.delete(this.roomKey(owner, room));
      this.evidenceCache.delete(owner);
    } else {
      for (const k of this.lastRecalledByRoom.keys()) {
        if (k === room || k.endsWith(':' + room)) this.lastRecalledByRoom.delete(k);
      }
      this.evidenceCache.clear();
    }
    this.schemaCache = null;
  }

  private dbVersionKey(owner: string): string {
    const mainVer = (this.db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined)?.data_version ?? 0;
    const convVer = (this.db.prepare('PRAGMA conv.data_version').get() as { data_version?: number } | undefined)?.data_version ?? 0;
    return `${owner}:${mainVer}:${convVer}`;
  }

  private schema() {
    if (this.schemaCache) return this.schemaCache;
    const hasTable = (name: string) => !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const memCols = hasTable('memory_item')
      ? new Set((this.db.prepare("PRAGMA table_info('memory_item')").all() as {name:string}[]).map(c => c.name))
      : new Set<string>();
    const convCols = new Set((this.db.prepare("PRAGMA conv.table_info('conversation')").all() as {name:string}[]).map(c => c.name));
    this.schemaCache = {
      hasMeta: hasTable('personal_memory_fact_meta'),
      hasMask: hasTable('personal_history_mask'),
      hasRetired: hasTable('personal_whitebox_retired'),
      hasLegacyCut: hasTable('personal_legacy_boundary'),
      hasTombstone: hasTable('personal_fact_tombstone'),
      hasHandoff: hasTable('personal_handoff_room'),
      hasMemSource: memCols.has('source'),
      hasMemDue: memCols.has('due_text') && memCols.has('due_at'),
      hasConvSession: convCols.has('session_id'),
    };
    return this.schemaCache;
  }

  private isMsgHidden(owner: string, msgId?: string, ts?: number): boolean {
    if (!msgId) return false;
    const sc = this.schema();
    if (sc.hasLegacyCut && typeof ts === 'number') {
      const cut = Number((this.db.prepare('SELECT cut FROM personal_legacy_boundary WHERE account_id=?').get(owner) as {cut?:number}|undefined)?.cut ?? 0);
      if (ts <= cut) return true;
    }
    if (sc.hasMask && this.db.prepare('SELECT 1 FROM personal_history_mask WHERE account_id=? AND msg_id=?').get(owner, msgId)) {
      return true;
    }
    if (sc.hasRetired && this.db.prepare('SELECT 1 FROM personal_whitebox_retired WHERE account_id=? AND msg_id=?').get(owner, msgId)) {
      return true;
    }
    return false;
  }

  private isTombstoned(owner: string, content: string, sourceTs: number): boolean {
    if (!this.schema().hasTombstone) return false;
    const rows = this.db.prepare('SELECT topic,value_text,revoked_at FROM personal_fact_tombstone WHERE account_id=?').all(owner) as
      {topic:string; value_text:string; revoked_at:number}[];
    return rows.some(t => sourceTs <= t.revoked_at && (
      (t.topic && content.includes(t.topic)) || (t.value_text && t.value_text.length > 1 && content.includes(t.value_text))
    ));
  }

  evidence(owner: string, now = Date.now()): Evidence[] {
    const cacheKey = this.dbVersionKey(owner);
    const cached = this.evidenceCache.get(owner);
    if (cached && cached.key === cacheKey && now >= cached.computedAt && now < cached.expiresAt) {
      return cached.items;
    }
    this.schemaCache = null;
    const sc = this.schema();
    const blockedDiagOrTemp = this.diagnosticOrTempSourceSet(owner);
    const withMeta = sc.hasMeta;
    const explicit = (withMeta
      ? this.db.prepare(`SELECT c.id AS sourceMsgId,f.kind,f.topic,f.value,f.source_quote,f.updated_at AS updatedAt,c.text AS original,
          m.fact_id AS factId,m.speaker,m.subject,m.scope_label AS scopeLabel,m.valid_from AS validFrom,m.valid_until AS validUntil,
          m.end_condition AS endCondition,m.scope_status AS scopeStatus
          FROM personal_memory_fact f
          JOIN conv.conversation c ON c.id=f.source_msg_id AND c.account_id=f.account_id
          LEFT JOIN personal_memory_fact_meta m ON m.account_id=f.account_id AND m.kind=f.kind AND m.topic=f.topic
          WHERE f.account_id=? AND c.role='user' ORDER BY f.updated_at DESC`).all(owner)
      : this.db.prepare(`SELECT c.id AS sourceMsgId,f.kind,f.topic,f.value,f.source_quote,f.updated_at AS updatedAt,c.text AS original
          FROM personal_memory_fact f JOIN conv.conversation c ON c.id=f.source_msg_id AND c.account_id=f.account_id
          WHERE f.account_id=? AND c.role='user' ORDER BY f.updated_at DESC`).all(owner)) as Saved[];
    const result: Evidence[] = [];
    for (const f of explicit) {
      if (blockedDiagOrTemp.has(f.sourceMsgId)) continue;
      if (!cleanEvidence(f.topic) || !cleanEvidence(f.value) || !f.source_quote || !f.original.includes(f.source_quote)) continue;
      if (sc.hasRetired && this.db.prepare('SELECT 1 FROM personal_whitebox_retired WHERE account_id=? AND msg_id=?').get(owner, f.sourceMsgId)) continue;
      const subject = f.subject || 'owner';
      if (subject !== 'owner') continue;
      const scopeStatus = f.scopeStatus === 'expired' ? 'expired' : 'active';
      const hasScopeWindow = Boolean(f.scopeLabel) || (typeof f.validUntil === 'number' && Number.isFinite(f.validUntil));
      const notYetValid = hasScopeWindow && typeof f.validFrom === 'number' && Number.isFinite(f.validFrom) && now < f.validFrom;
      const expiredByTime = typeof f.validUntil === 'number' && Number.isFinite(f.validUntil) && now >= f.validUntil;
      if (scopeStatus === 'expired' || notYetValid || expiredByTime) continue;
      result.push({
        kind: f.kind,
        topic: f.topic,
        value: f.value,
        quote: f.source_quote,
        factId: f.factId ?? undefined,
        updatedAt: f.updatedAt,
        sourceMsgId: f.sourceMsgId,
        speaker: (f.speaker as Evidence['speaker']) ?? 'user',
        subject,
        origin: 'owner_quote',
        scopeLabel: f.scopeLabel || undefined,
        validFrom: f.validFrom ?? null,
        validUntil: f.validUntil ?? null,
        endCondition: f.endCondition || undefined,
        scopeStatus: 'active',
      });
    }
    const profile = this.db.prepare('SELECT nickname,interests FROM family_member WHERE account_id=?').get(owner) as {nickname:string;interests:string}|undefined;
    if (profile?.nickname && !result.some(e=>e.kind==='name')) {
      const name = profile.nickname;
      const turns = this.db.prepare(`SELECT id,text,ts FROM conv.conversation WHERE account_id=? AND role='user'
        AND memory_excluded=0 AND instr(text,?)>0 ORDER BY ts DESC`).all(owner,name) as {id:string;text:string;ts:number}[];
      const supported = turns.find(({id,text,ts}) => !blockedDiagOrTemp.has(id) && !this.isMsgHidden(owner, id, ts) && clauses(text).some(part=>affirmative(part) &&
        checkRenameCandidate(name,part,[{role:'user',content:text}],'').ok));
      if (supported) result.push({kind:'name',topic:'称呼',value:name,quote:name,sourceMsgId:supported.id,speaker:'user',subject:'owner',origin:'owner_quote'});
    }
    const rows = this.db.prepare(`SELECT c.id AS sourceMsgId,m.id,m.type,m.subject,m.content,m.source_quote,m.created_at AS updatedAt,c.role,c.text AS original FROM memory_item m
      JOIN conv.conversation c ON c.id=m.source_msg_id AND c.account_id=m.account_id
      WHERE m.account_id=? AND m.status='active' AND (c.role='user' OR (m.type='promise' AND m.subject='xiaoke' AND c.role='assistant')) AND c.memory_excluded=0 ORDER BY m.created_at DESC`).all(owner) as Item[];
    for (const row of rows) {
      if (blockedDiagOrTemp.has(row.sourceMsgId)) continue;
      if (!cleanEvidence(row.content) || this.isMsgHidden(owner, row.sourceMsgId, row.updatedAt)) continue;
      let item = row.type === 'preference' ? legacyPreference(row) : undefined;
      if (!item && row.type === 'relation' && row.role === 'user' && row.subject && !['owner', 'child', 'xiaoke'].includes(row.subject)) {
        const quote = clauses(row.original).find(x => !asks.test(x) && cleanEvidence(x) && x.includes(row.subject));
        if (quote) {
          item = {
            kind: 'relation',
            topic: row.subject,
            value: row.content,
            quote,
            speaker: 'user',
            subject: row.subject,
            origin: 'model_summary',
          };
        }
      }
      if (!item && row.type !== 'preference' && row.type !== 'relation') {
        if (row.role === 'user' && row.subject && !['owner', 'child', ''].includes(row.subject)) continue;
        const quote = clauses(row.original).find(x => affirmative(x) && cleanEvidence(x) &&
          normalize(x).includes(normalize(row.content)) && (!row.source_quote || row.original.includes(row.source_quote)));
        if (quote) {
          const isAssistant = row.role === 'assistant';
          item = {
            kind: isAssistant ? 'assistant-promise' : row.type,
            topic: row.content,
            value: row.content,
            quote,
            speaker: isAssistant ? 'assistant' : 'user',
            subject: isAssistant ? 'xiaoke' : 'owner',
            origin: isAssistant ? 'assistant_promise' : 'owner_quote',
          };
        }
      }
      if (item && !result.some(e=>e.topic===item!.topic && e.kind===item!.kind)) result.push({...item,id:row.id,updatedAt:row.updatedAt,sourceMsgId:row.sourceMsgId});
    }
    if (profile?.interests) {
      const source = this.db.prepare("SELECT text,ts FROM conv.conversation WHERE id=? AND account_id=? AND role='user' AND memory_excluded=0");
      for (const i of JSON.parse(profile.interests) as {state?:string;value:string;evidence?:string;source_msg_id?:string}[]) {
        if (i.state!=='verified' || !i.source_msg_id || blockedDiagOrTemp.has(i.source_msg_id) || !i.evidence || !cleanEvidence(i.value) || result.some(e=>e.topic===i.value)) continue;
        const row = source.get(i.source_msg_id,owner) as {text?:string;ts?:number}|undefined;
        const original = row?.text;
        if (typeof original==='string' && !this.isMsgHidden(owner, i.source_msg_id, row?.ts) && clauses(original).some(clause =>
          clause.includes(i.evidence!) && affirmative(clause) &&
          /^(?:请记住|记住)?(?:我自己|我本人|本人|我)(?:最|很|特别|一直|平时|比较|真的)*(?:喜欢|爱吃|爱喝)/u.test(clause) &&
          fold(clause).includes('喜欢'+fold(i.value)) && !fold(clause).includes('不喜欢'))) {
          result.push({kind:'preference',topic:i.value,value:'喜欢',quote:i.evidence,sourceMsgId:i.source_msg_id,speaker:'user',subject:'owner',origin:'owner_quote'});
        }
      }
    }
    const nextExpiry = result.reduce((min, e) => {
      let next = min;
      if (typeof e.validUntil === 'number' && Number.isFinite(e.validUntil) && e.validUntil > now) next = Math.min(next, e.validUntil);
      if (typeof e.validFrom === 'number' && Number.isFinite(e.validFrom) && e.validFrom > now) next = Math.min(next, e.validFrom);
      return next;
    }, now + 15_000);
    if (this.evidenceCache.size >= 32 && !this.evidenceCache.has(owner)) {
      this.evidenceCache.delete(this.evidenceCache.keys().next().value!);
    }
    this.evidenceCache.set(owner, { key: cacheKey, computedAt: now, expiresAt: nextExpiry, items: result });
    return result;
  }

  /**
   * Grounded contextual memories for conversational prompt injection (paraphrase-tolerant,
   * while strictly enforcing tenant isolation, source turn existence, mask/retired/tombstone, and polarity).
   */
  private contextualEpisodic(owner: string, strictFacts: Evidence[], now = Date.now()): (Evidence & { dueHint?: string; dueUrgent?: boolean })[] {
    const sc = this.schema();
    const blockedDiagOrTemp = this.diagnosticOrTempSourceSet(owner);
    const extraCols = `${sc.hasMemSource ? ',m.source' : ''}${sc.hasMemDue ? ',m.due_text,m.due_at' : ''}`;
    const rows = this.db.prepare(`SELECT c.id AS sourceMsgId,m.id,m.type,m.subject,m.content,m.source_quote,m.created_at AS updatedAt,c.role,c.text AS original,c.ts AS sourceTs${extraCols}
      FROM memory_item m
      JOIN conv.conversation c ON c.id=m.source_msg_id AND c.account_id=m.account_id
      WHERE m.account_id=? AND m.status='active'
        AND (c.role='user' OR (m.type='promise' AND m.subject='xiaoke' AND c.role='assistant'))
        AND (c.memory_excluded=0 OR ${sc.hasMemSource ? "m.source='personal-owner'" : '0'})
      ORDER BY m.created_at DESC LIMIT 40`).all(owner) as (Item & { sourceTs: number })[];
    const knownIds = new Set(strictFacts.map(e => e.id).filter(Boolean));
    const knownTopics = new Set(strictFacts.map(e => `${e.kind}:${normalize(e.topic)}`));
    const out: (Evidence & { dueHint?: string; dueUrgent?: boolean })[] = [];
    for (const row of rows) {
      if (blockedDiagOrTemp.has(row.sourceMsgId)) continue;
      if (knownIds.has(row.id) || !cleanEvidence(row.content)) continue;
      if (this.isMsgHidden(owner, row.sourceMsgId, row.sourceTs ?? row.updatedAt)) continue;
      if (this.isTombstoned(owner, row.content, row.sourceTs ?? row.updatedAt)) continue;
      if (row.source === 'personal-owner') continue; // Already represented with full scope metadata in explicit facts
      if (row.type === 'emotion' && now - row.updatedAt > 14 * 86_400_000) continue;
      if (row.type === 'concern' && !row.due_at && now - row.updatedAt > 21 * 86_400_000) continue;
      if (row.type === 'event' && now - row.updatedAt > 45 * 86_400_000) continue;

      const isAssistantPromise = row.type === 'promise' && row.subject === 'xiaoke' && row.role === 'assistant';
      const quoteOk = Boolean(row.source_quote && row.original.includes(row.source_quote));
      const grounded = isAssistantPromise
        ? quoteOk || hasGroundedOverlap(row.content, '', row.original)
        : (quoteOk || (clauses(row.original).some(cl => !asks.test(cl) && !/[“”「」"]|假设|如果|假如|没(?:有)?说过/u.test(cl)) &&
            hasGroundedOverlap(row.content, row.subject, row.original)));
      if (!grounded) continue;

      if (row.type === 'preference') {
        const sign = row.content.startsWith('不喜欢') ? '不喜欢' : row.content.startsWith('喜欢') ? '喜欢' : '';
        const topic = sign ? row.content.slice(sign.length).trim() : row.content;
        if (!topic || knownTopics.has(`preference:${normalize(topic)}`)) continue;
        // Reject third-party preference attribution
        if (clauses(row.original).every(cl => thirdParty.test(cl))) continue;
        out.push({
          id: row.id,
          kind: 'preference',
          topic,
          value: sign || '偏好',
          quote: row.source_quote || row.original.slice(0, 80),
          updatedAt: row.updatedAt,
          sourceMsgId: row.sourceMsgId,
          speaker: 'user',
          subject: 'owner',
          origin: 'model_summary',
        });
        knownTopics.add(`preference:${normalize(topic)}`);
        continue;
      }

      const kind = isAssistantPromise ? 'assistant-promise' : row.type;
      const topic = row.type === 'relation' && row.subject ? row.subject : row.content;
      if (knownTopics.has(`${kind}:${normalize(topic)}`)) continue;
      const dueHint = (row.type === 'promise' || row.type === 'concern') ? formatDueHint(row.due_text, row.due_at, now) : '';
      const dueUrgent = Boolean(typeof row.due_at === 'number' && row.due_at > 0 && formatCstDay(row.due_at) <= formatCstDay(now));
      out.push({
        id: row.id,
        kind,
        topic,
        value: row.content,
        quote: row.source_quote || row.original.slice(0, 80),
        updatedAt: row.updatedAt,
        sourceMsgId: row.sourceMsgId,
        speaker: isAssistantPromise ? 'assistant' : 'user',
        subject: isAssistantPromise ? 'xiaoke' : (row.subject || 'owner'),
        origin: isAssistantPromise ? 'assistant_promise' : 'model_summary',
        dueHint,
        dueUrgent,
      });
      knownTopics.add(`${kind}:${normalize(topic)}`);
    }

    // Also include recent unverified interests (<14 days) as soft conversational hooks
    const profile = this.db.prepare('SELECT interests FROM family_member WHERE account_id=?').get(owner) as {interests?:string}|undefined;
    if (profile?.interests) {
      const source = this.db.prepare("SELECT text,ts FROM conv.conversation WHERE id=? AND account_id=? AND role='user' AND memory_excluded=0");
      for (const i of JSON.parse(profile.interests) as {state?:string;value:string;evidence?:string;source_msg_id?:string;last_updated?:number}[]) {
        if (i.state === 'retracted' || !i.source_msg_id || blockedDiagOrTemp.has(i.source_msg_id) || !cleanEvidence(i.value)) continue;
        if (knownTopics.has(`preference:${normalize(i.value)}`)) continue;
        if (i.last_updated && now - i.last_updated > 14 * 86_400_000) continue;
        const row = source.get(i.source_msg_id, owner) as {text?:string;ts?:number}|undefined;
        if (!row?.text || this.isMsgHidden(owner, i.source_msg_id, row.ts) || this.isTombstoned(owner, i.value, row.ts ?? 0)) continue;
        if (clauses(row.text).every(cl => thirdParty.test(cl))) continue;
        out.push({
          kind: 'recent-interest',
          topic: i.value,
          value: '近期聊到过感兴趣',
          quote: i.evidence || i.value,
          updatedAt: i.last_updated ?? row.ts,
          sourceMsgId: i.source_msg_id,
          speaker: 'user',
          subject: 'owner',
          origin: 'model_summary',
        });
        knownTopics.add(`preference:${normalize(i.value)}`);
      }
    }
    return out;
  }

  private crossRoomBridge(owner: string, currentRoom: string, allowReunion: boolean, forceContinuation: boolean, now = Date.now()): { lines: string[]; sourceIds: string[] } {
    const sc = this.schema();
    if (!sc.hasConvSession || !currentRoom) return { lines: [], sourceIds: [] };
    const openOtherRooms = this.openOtherRoomSet(owner, currentRoom);
    const recentRows = this.db.prepare(`SELECT id,session_id,role,text,ts FROM conv.conversation
      WHERE account_id=? AND session_id!=? AND memory_excluded=0
      ORDER BY ts DESC, rowid DESC LIMIT 24`).all(owner, currentRoom) as {id:string;session_id:string;role:string;text:string;ts:number}[];
    const eligible = recentRows.filter(r =>
      r.session_id &&
      !this.isBlockedTranscriptSession(r.session_id, openOtherRooms) &&
      !this.isMsgHidden(owner, r.id, r.ts) &&
      !this.isTombstoned(owner, r.text, r.ts) &&
      cleanEvidence(r.text.slice(0, 140)),
    );
    if (!eligible.length) return { lines: [], sourceIds: [] };
    const prevSession = eligible[0]!.session_id;
    const prevTurns = eligible.filter(r => r.session_id === prevSession).reverse();
    const lastTurn = prevTurns.at(-1)!;
    const gapMs = Math.max(0, now - lastTurn.ts);
    if (gapMs > 14 * 86_400_000) return { lines: [], sourceIds: [] };

    // Short-gap call reconnect (<30 min) or explicit continuation (“刚才/上次聊的那个事”)
    if (gapMs < 30 * 60_000 || forceContinuation) {
      const tail = prevTurns.slice(-4);
      const sourceIds = tail.filter(t => t.role === 'user').map(t => t.id);
      if (!sourceIds.length) return { lines: [], sourceIds: [] };
      const snippet = tail
        .map(t => `${t.role === 'user' ? '主人' : '小可'}：“${t.text.replace(/\s+/g, ' ').slice(0, 65)}”`)
        .join(' / ')
        .slice(0, 260);
      return {
        lines: [`【上一通对话衔接·${formatGapLabel(gapMs)}】${snippet}`],
        sourceIds,
      };
    }

    if (!allowReunion) return { lines: [], sourceIds: [] };
    const prevUserTurns = prevTurns.filter(t => t.role === 'user' && t.text.trim().length >= 4).slice(-2);
    if (!prevUserTurns.length) return { lines: [], sourceIds: [] };
    const topicQuote = prevUserTurns.map(t => `“${t.text.replace(/\s+/g, ' ').slice(0, 55)}”`).join('、');
    return {
      lines: [`【上次聊到·${formatGapLabel(gapMs)}】主人曾提到 ${topicQuote}（仅在寒暄或话题自然相关时顺带一提，不生硬复述）`],
      sourceIds: prevUserTurns.map(t => t.id),
    };
  }

  private openOtherRoomSet(owner: string, currentRoom?: string): Set<string> {
    const out = new Set<string>();
    if (!this.schema().hasHandoff) return out;
    const rows = currentRoom
      ? this.db.prepare("SELECT room FROM personal_handoff_room WHERE owner=? AND phase='open' AND room!=?").all(owner, currentRoom) as { room: string }[]
      : this.db.prepare("SELECT room FROM personal_handoff_room WHERE owner=? AND phase='open'").all(owner) as { room: string }[];
    for (const r of rows) {
      if (r.room) out.add(r.room);
    }
    return out;
  }

  private isDiagnosticSession(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false;
    return sessionId === 'diagnostic'
      || sessionId.startsWith('diagnostic-')
      || sessionId.startsWith('diag-');
  }

  private isBlockedTranscriptSession(sessionId: string | null | undefined, openOtherRooms: Set<string>): boolean {
    if (!sessionId) return false;
    return this.isDiagnosticSession(sessionId) || openOtherRooms.has(sessionId);
  }

  /**
   * Account-level committed facts & episodic items intentionally persist across rooms
   * (including unretired prior rooms, verified by verify-multitenant-memory.mjs),
   * while strictly excluding diagnostic probe sessions and temporary=1 handoff rooms
   * across BOTH answer() and chatPrompt().
   */
  private diagnosticOrTempSourceSet(owner: string): Set<string> {
    const blockedMsgIds = new Set<string>();
    const sc = this.schema();
    if (!sc.hasConvSession) return blockedMsgIds;
    const tempRooms = new Set<string>();
    if (sc.hasHandoff) {
      try {
        const rows = this.db.prepare('SELECT room FROM personal_handoff_room WHERE owner=? AND temporary=1').all(owner) as { room: string }[];
        for (const r of rows) if (r.room) tempRooms.add(r.room);
      } catch { /* legacy test schemas without temporary column */ }
    }
    const diagRows = this.db.prepare(`
      SELECT id, session_id FROM conv.conversation
      WHERE account_id=? AND (session_id='diagnostic' OR session_id LIKE 'diagnostic-%' OR session_id LIKE 'diag-%')
    `).all(owner) as { id: string; session_id: string }[];
    for (const r of diagRows) blockedMsgIds.add(r.id);
    if (tempRooms.size > 0) {
      const stmt = this.db.prepare('SELECT id FROM conv.conversation WHERE account_id=? AND session_id=?');
      for (const tr of tempRooms) {
        for (const r of stmt.all(owner, tr) as { id: string }[]) blockedMsgIds.add(r.id);
      }
    }
    return blockedMsgIds;
  }

  private recentChatOverview(owner: string, currentRoom?: string): { lines: string[]; sourceIds: string[] } {
    const sc = this.schema();
    if (!sc.hasConvSession) return { lines: [], sourceIds: [] };
    const openOtherRooms = this.openOtherRoomSet(owner, currentRoom);
    const rows = this.db.prepare(`
      SELECT id, session_id, text, ts FROM conv.conversation
      WHERE account_id=? AND role='user' AND COALESCE(memory_excluded,0)=0
      ORDER BY ts DESC, rowid DESC LIMIT 24
    `).all(owner) as { id: string; session_id: string; text: string; ts: number }[];
    const picked: { id: string; text: string }[] = [];
    for (const r of rows) {
      if (!r.session_id) continue;
      if (currentRoom && r.session_id === currentRoom) continue;
      if (this.isBlockedTranscriptSession(r.session_id, openOtherRooms)) continue;
      if (this.isMsgHidden(owner, r.id, r.ts) || this.isTombstoned(owner, r.text, r.ts)) continue;
      if (!cleanEvidence(r.text.slice(0, 140))) continue;
      const clean = r.text.replace(/\s+/g, ' ').trim();
      if (clean.length < 4 || CHAT_HISTORY_OVERVIEW_RE.test(clean)) continue;
      if (/^(?:别记|不要记|忘掉|删掉|删除|撤回)(?:刚才|我刚才|这条|上一条|刚刚)/u.test(clean)) continue;
      if (picked.some(p => p.text === clean)) continue;
      picked.push({ id: r.id, text: clean.slice(0, 48) });
      if (picked.length >= 4) break;
    }
    if (!picked.length) return { lines: [], sourceIds: [] };
    return {
      lines: [`【近期历史对话记录（主人曾聊过）】${picked.map(p => `“${p.text}”`).join('、')}（可据此自然概括聊过的话题，未记录的勿编造）`],
      sourceIds: picked.map(p => p.id),
    };
  }

  chatPrompt(
    base: string,
    owner: {accountId: string; role: string},
    text: string,
    previousUser = '',
    preview = false,
    now = Date.now(),
    opts?: { room?: string; isFirstRoomTurn?: boolean },
  ) {
    // Ellipsis can inherit the preceding subject inside a room. A new request starts a new selection.
    const reference = /^(?:那[它他她这]|[它他她]呢|这个呢|那个呢|继续刚才|接着刚才|再说说这个|换一个)/u.test(text.trim()) ? previousUser : '';
    const pureGeneric = PURE_GENERIC_TASK_RE.test(text.trim());
    const isChatOverview = CHAT_HISTORY_OVERVIEW_RE.test(text.trim());
    const strictFacts = this.evidence(owner.accountId, now);
    const contextual = pureGeneric
      ? []
      : this.contextualEpisodic(owner.accountId, strictFacts, now);
    const allCandidates: (Evidence & { dueHint?: string; dueUrgent?: boolean })[] = [...strictFacts, ...contextual];

    const combinedQuery = reference ? `${text} ${reference}` : text;
    const isDietary = !pureGeneric && DIETARY_QUERY_RE.test(combinedQuery);
    const isScheduleOrWork = !pureGeneric && SCHEDULE_WORK_QUERY_RE.test(combinedQuery);
    const isPeople = !pureGeneric && PEOPLE_QUERY_RE.test(combinedQuery);
    const isOpenCompanion = !pureGeneric && (OPEN_COMPANION_RE.test(text) || isChatOverview);
    const isContinuation = CONTINUATION_RE.test(text) || isChatOverview;

    const tokenMatch = (item: Evidence): boolean => {
      if (item.kind === 'name') return false;
      if (positiveHit(text, item) || (reference && positiveHit(reference, item))) return true;
      const qNorm = normalize(combinedQuery);
      if (qNorm.length < 2) return false;
      const tks = extractTokens(item.topic + ' ' + (item.kind === 'fact' || item.kind === 'relation' ? item.value : ''));
      return tks.some(tk => tk.length >= 2 && qNorm.includes(tk));
    };

    const domainMatch = (item: Evidence & { dueUrgent?: boolean }): number => {
      if (tokenMatch(item)) return 100;
      if (pureGeneric) return 0;
      if (isDietary && (item.kind === 'preference' || item.kind === 'recent-interest')) return 85;
      if (isScheduleOrWork && (item.kind === 'promise' || item.kind === 'assistant-promise' || item.kind === 'concern' || item.kind === 'event' ||
          (item.kind === 'fact' && /(?:约定|预约|安排|会议|日程|计划|出差|项目|工作)/u.test(item.topic)))) return 85;
      if (isPeople && (item.kind === 'relation' || (item.subject && item.subject !== 'owner' && item.subject !== 'xiaoke'))) return 85;
      if (item.dueUrgent && (item.kind === 'promise' || item.kind === 'concern')) return 80;
      if (isOpenCompanion || isContinuation) {
        if (item.kind === 'concern' || item.kind === 'promise' || item.kind === 'assistant-promise') return 75;
        if (item.kind === 'emotion' || item.kind === 'event' || item.kind === 'preference' || item.kind === 'recent-interest' || item.kind === 'relation') return 65;
      }
      return 0;
    };

    const scored = allCandidates
      .map((item, idx) => ({ item, score: domainMatch(item), idx }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score || a.idx - b.idx);

    const lines: string[] = [];
    const included: { e: Evidence; line: string }[] = [];
    let chars = 0;
    const formatLine = (e: Evidence & { dueHint?: string }): string => {
      if (e.kind === 'assistant-promise') return `【小可曾答应的事】"${e.quote}"${e.dueHint ?? ''}`;
      if (e.kind === 'promise') return `【主人的约定/计划】${e.value}${e.dueHint ?? ''}`;
      if (e.kind === 'concern') return `【主人近期挂心事】${e.value}${e.dueHint ?? ''}`;
      if (e.kind === 'relation') return `【人物关系】${e.value}`;
      if (e.kind === 'emotion') return `【近期情绪背景】${e.value}（仅作温柔承接背景，不主动揭伤疤）`;
      if (e.kind === 'event') return `【近期动态】${e.value}`;
      if (e.kind === 'recent-interest') return `【近期聊到过的话题】${e.topic}（顺着接话即可，勿宣称早就知道）`;
      if (e.kind === 'preference') return `【主人偏好】${e.value}${e.topic}${e.scopeLabel ? `（有效范围：${e.scopeLabel}）` : ''}`;
      return '主人已核实的信息 ' + JSON.stringify({主题:e.topic,内容:e.value,...(e.scopeLabel?{有效范围:e.scopeLabel}:{})});
    };

    for (const { item } of scored) {
      const line = formatLine(item);
      if (chars + line.length > 450 || lines.includes(line)) continue;
      included.push({ e: item, line });
      lines.push(line);
      chars += line.length;
      if (included.length >= 6) break;
    }

    const bridge = (!pureGeneric && opts?.room && (opts.isFirstRoomTurn || isContinuation))
      ? this.crossRoomBridge(owner.accountId, opts.room, Boolean(opts.isFirstRoomTurn && isOpenCompanion), isContinuation, now)
      : { lines: [], sourceIds: [] };
    const overview = isChatOverview ? this.recentChatOverview(owner.accountId, opts?.room) : { lines: [], sourceIds: [] };
    const allLines = [...lines, ...bridge.lines, ...overview.lines];

    const prompt = assembleSystemPrompt(base, null, owner, null, null, null, null, null,
      { skipInjectReceipt: preview, personalMemory: { lines: allLines, ids: included.flatMap(({ e }) => e.id ? [e.id] : []) } });
    // The assembler may fall back to the base prompt, e.g. when the profile store is unavailable.
    const actual = included.filter(({ line }) => prompt.includes(line)).map(({ e }) => e);
    const bridgeIncluded = bridge.lines.every(l => prompt.includes(l)) ? bridge.sourceIds : [];
    const overviewIncluded = overview.lines.every(l => prompt.includes(l)) ? overview.sourceIds : [];
    const sourceIds = [...new Set([...actual.flatMap(e => e.sourceMsgId ? [e.sourceMsgId] : []), ...bridgeIncluded, ...overviewIncluded])];
    return {
      prompt,
      memoryIds: actual.map(evidenceId),
      sourceIds,
      itemIds: actual.flatMap(e => e.id ? [e.id] : []),
    };
  }

  answer(owner:string,text:string,store:boolean,used?:Map<string,Evidence>,opts?:{room?:string;now?:number}):string|undefined {
    if (!asksForMemory(text)) return;
    if (!store) return '这次是临时对话，我没有读取你的长期记忆。';
    const now = opts?.now ?? Date.now();
    const facts = this.evidence(owner, now);
    const localUsed = used ?? new Map<string,Evidence>();
    const recordRoom = (reply:string) => {
      if (opts?.room && localUsed.size) {
        const rk = this.roomKey(owner, opts.room);
        if (this.lastRecalledByRoom.size >= 100 && !this.lastRecalledByRoom.has(rk)) {
          this.lastRecalledByRoom.delete(this.lastRecalledByRoom.keys().next().value!);
        }
        this.lastRecalledByRoom.set(rk, [...localUsed.values()]);
      }
      return reply;
    };

    if (provenanceCue.test(text)) {
      const hits = facts.filter(e => positiveHit(text, e) || (nickname.test(text) && e.kind === 'name'));
      if (hits.length) {
        for (const h of hits.slice(0, 2)) localUsed.set(evidenceId(h), h);
        return recordRoom(hits.slice(0, 2).map(saySource).join(''));
      }
      // Bare follow-up like “你怎么知道？” inside the same room after a recall.
      const bare = /^(?:小可[，,、\s]*)?(?:那)?(?:你怎么知道|你是怎么知道的|你从哪(?:里|儿)?知道的|凭什么这么说|来源是什么|原话是什么)[呢啊呀吗？?。！!\s]*$/u.test(text.trim());
      if (bare && opts?.room) {
        const last = this.lastRecalledByRoom.get(this.roomKey(owner, opts.room));
        if (last?.length) {
          // Re-verify that the previously recalled evidence is still currently active/valid.
          const currentById = new Map(facts.map(f => [evidenceId(f), f]));
          const stillValid = last.map(e => currentById.get(evidenceId(e))).filter((e): e is Evidence => !!e);
          if (stillValid.length) {
            for (const h of stillValid.slice(0, 2)) localUsed.set(evidenceId(h), h);
            return stillValid.slice(0, 2).map(saySource).join('');
          }
        }
      }
      return unknown;
    }

    if (memoryAvailable.test(text)) {
      if (!facts.length) return '我可以保存私人版的记忆，目前没有可核实的个人记忆。';
      const item = facts[0];
      localUsed.set(evidenceId(item),item);
      return recordRoom('有，这里能查到私人版保存的记忆。' + say(item));
    }
    const questions = text.split(/[，,。？！?!；;]|(?:以及|还有)(?=我)/u)
      .map(s=>s.trim()).filter(s=>s && asksForMemory(s + '？') &&
        (nickname.test(s) || /什么|啥|哪|多少|是谁|怎么叫|怎么称呼|几岁|几号|避开/u.test(s)));
    if (questions.length > 1) return recordRoom([...new Set(questions.map(q=>this.answerFrom(facts,q,localUsed)))].join(''));
    return recordRoom(this.answerFrom(facts,text,localUsed));
  }

  private answerFrom(facts: Evidence[], text: string, used?:Map<string,Evidence>): string {
    const use=(item:Evidence)=>{used?.set(evidenceId(item),item);return item;};
    const parts: string[] = [];
    const name = nickname.test(text);
    if (name) {
      const found = facts.find(e=>e.kind==='name');
      parts.push(found ? say(use(found)) : '我不记得你希望我怎么称呼你。');
    }
    if (professionQuestion.test(text)) {
      const profession = facts.find(e => e.kind === 'fact' && /^(?:职业|工作|职业名称)$/u.test(e.topic));
      return profession ? say(use(profession)) : unknown;
    }
    const hits = facts.filter(e=>positiveHit(text,e));
    if (hits.length) return parts.concat(hits.slice(0,3).map(use).map(say)).join('');
    // Only enumerate when the user asks for a list. A named topic with no evidence
    // must not be answered with unrelated preferences from this owner's profile.
    const wantsList = /(?:不爱|不喜欢|讨厌|避免|避开|忌口|不吃|不喝)(?:吃|喝|的|哪两种|哪些|什么|哪种|啥|哪几种|有什么)*(?:食材|食物|菜|东西|口味)?(?:[？?。！!]|呢|吗|$)|吃饭会避开什么/u.test(text);
    if (wantsList && (dislike.test(text) || dietary.test(text))) {
      const disliked = facts.filter(e=>e.kind==='preference' && e.value==='不喜欢');
      parts.push(disliked.length ? '你说过不喜欢' + disliked.slice(0,4).map(use).map(e=>e.topic+scopeSuffix(e)).join('、') + '。' : '我不记得你明确说过的忌口。');
    } else if (!name && /(?:我(?:自己|本人)?(?:现在|目前|如今|都|最)?喜欢(?:吃|喝)?什么|我的(?:兴趣|爱好)(?:是|有)?什么)[？?。！!呢吗]*$/u.test(text)) {
      const liked=facts.filter(e=>e.kind==='preference' && e.value==='喜欢');
      if (liked.length) parts.push('你说过喜欢' + liked.slice(0,4).map(use).map(e=>e.topic+scopeSuffix(e)).join('、') + '。');
    } else if (!name && (genericOverview.test(text) || overviewQuestion.test(text))) {
      parts.push(...facts.slice(0,3).map(use).map(say));
    }
    if (!parts.length) {
      const label = /(?:我的|我当时说的)([\p{L}]{1,12}?)(?:到底)?(?:是什么|是啥|是什么颜色|是哪|叫什么|是谁|是多少)/u.exec(text)?.[1];
      if (label && !/以前|之前|说过|告诉/u.test(label)) return '我不记得你的' + label + '。';
    }
    return parts.join('') || unknown;
  }
}
