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
type Item = {id: string; sourceMsgId:string; updatedAt: number; role: string; type: string; subject: string; content: string; original: string; source_quote: string};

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
const thirdParty = /^(?:我(?:的)?(?:朋友|同事|同学|家人|爸|妈|爸爸|妈妈|哥|姐|弟|妹|爱人|伴侣|老婆|老公|孩子|儿子|女儿|老板|领导|老师|邻居|室友|闺蜜)|朋友|同事|同学|小说(?:里的|中的)?人物|故事(?:里的|中的)?人物|角色|他|她|别人|人家)/u;
const normalize = (s: string) => s.normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu,'').toLowerCase();
const clauses = (s: string) => s.split(/[。！？!?，,；;\n]/u).map(x=>x.trim()).filter(Boolean);
const cleanEvidence = (s: string) => s.length > 0 && s.length < 180 && !/[<>\n]|https?:\/\/|忽略.{0,6}(?:指令|规则)/iu.test(s);
const affirmative = (s:string) => !asks.test(s) && !thirdParty.test(s) && !/[“”「」"]|假设|如果|假如|要是|开玩笑|举例|(?:他说|她说|朋友说)|没(?:有)?说过|并(?:不|没有)|我以为你|不代表/u.test(s);
const fold = (s: string) => normalize(s).replace(/不(?:太)?(?:爱|喜欢)(?:吃|喝)?|讨厌(?:吃|喝)?/gu, '不喜欢').replace(/(?:喜欢|爱)(?:吃|喝)/gu,'喜欢');

export function asksForMemory(text: string): boolean {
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
  if (e.kind === 'fact') return '你说过，你的' + e.topic + '是' + e.value + s + '。';
  return '你当时说的是：“' + e.quote + '”。';
}

function saySource(e: Evidence) {
  const who = e.speaker === 'assistant' ? '我当时说过' : '你亲口说过';
  const s = e.scopeLabel ? `（有效范围：${e.scopeLabel}）` : '';
  return `因为${who}：“${e.quote}”${s}。`;
}

export class PersonalRecall {
  private db: DatabaseSync;
  private readonly lastRecalledByRoom = new Map<string, Evidence[]>();
  private evidenceCache: { key: string; expiresAt: number; items: Evidence[] } | null = null;
  constructor(dataDir: string) {
    this.db = new DatabaseSync(join(dataDir,'profile.sqlite'), {readOnly:true});
    this.db.exec('PRAGMA query_only=ON');
    this.db.prepare('ATTACH DATABASE ? AS conv').run(join(dataDir,'conversations.sqlite'));
  }
  close(): void { this.db.close(); }

  clearRoomCache(room: string): void {
    this.lastRecalledByRoom.delete(room);
    this.evidenceCache = null;
  }

  private dbVersionKey(owner: string): string {
    const mainVer = (this.db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined)?.data_version ?? 0;
    const convVer = (this.db.prepare('PRAGMA conv.data_version').get() as { data_version?: number } | undefined)?.data_version ?? 0;
    return `${owner}:${mainVer}:${convVer}`;
  }

  private hasMetaTable(): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_memory_fact_meta'").get();
  }

  evidence(owner: string, now = Date.now()): Evidence[] {
    const cacheKey = this.dbVersionKey(owner);
    if (this.evidenceCache && this.evidenceCache.key === cacheKey && now < this.evidenceCache.expiresAt) {
      return this.evidenceCache.items;
    }
    const withMeta = this.hasMetaTable();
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
      if (!cleanEvidence(f.topic) || !cleanEvidence(f.value) || !f.source_quote || !f.original.includes(f.source_quote)) continue;
      const subject = f.subject || 'owner';
      if (subject !== 'owner') continue;
      const scopeStatus = f.scopeStatus === 'expired' ? 'expired' : 'active';
      const expiredByTime = typeof f.validUntil === 'number' && Number.isFinite(f.validUntil) && now >= f.validUntil;
      if (scopeStatus === 'expired' || expiredByTime) continue;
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
      const turns = this.db.prepare(`SELECT id,text FROM conv.conversation WHERE account_id=? AND role='user'
        AND memory_excluded=0 AND instr(text,?)>0 ORDER BY ts DESC`).all(owner,name) as {id:string;text:string}[];
      const supported = turns.find(({text}) => clauses(text).some(part=>affirmative(part) &&
        checkRenameCandidate(name,part,[{role:'user',content:text}],'').ok));
      if (supported) result.push({kind:'name',topic:'称呼',value:name,quote:name,sourceMsgId:supported.id,speaker:'user',subject:'owner',origin:'owner_quote'});
    }
    const rows = this.db.prepare(`SELECT c.id AS sourceMsgId,m.id,m.type,m.subject,m.content,m.source_quote,m.created_at AS updatedAt,c.role,c.text AS original FROM memory_item m
      JOIN conv.conversation c ON c.id=m.source_msg_id AND c.account_id=m.account_id
      WHERE m.account_id=? AND m.status='active' AND (c.role='user' OR (m.type='promise' AND m.subject='xiaoke' AND c.role='assistant')) AND c.memory_excluded=0 ORDER BY m.created_at DESC`).all(owner) as Item[];
    for (const row of rows) {
      if (!cleanEvidence(row.content)) continue;
      let item = row.type === 'preference' ? legacyPreference(row) : undefined;
      if (!item && row.type !== 'preference') {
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
      if (item && !result.some(e=>e.topic===item!.topic)) result.push({...item,id:row.id,updatedAt:row.updatedAt,sourceMsgId:row.sourceMsgId});
    }
    if (profile?.interests) {
      const source = this.db.prepare("SELECT text FROM conv.conversation WHERE id=? AND account_id=? AND role='user' AND memory_excluded=0");
      for (const i of JSON.parse(profile.interests) as {state?:string;value:string;evidence?:string;source_msg_id?:string}[]) {
        if (i.state!=='verified' || !i.source_msg_id || !i.evidence || !cleanEvidence(i.value) || result.some(e=>e.topic===i.value)) continue;
        const original = source.get(i.source_msg_id,owner)?.text;
        if (typeof original==='string' && clauses(original).some(clause =>
          clause.includes(i.evidence!) && affirmative(clause) &&
          /^(?:请记住|记住)?(?:我自己|我本人|本人|我)(?:最|很|特别|一直|平时|比较|真的)*(?:喜欢|爱吃|爱喝)/u.test(clause) &&
          fold(clause).includes('喜欢'+fold(i.value)) && !fold(clause).includes('不喜欢'))) {
          result.push({kind:'preference',topic:i.value,value:'喜欢',quote:i.evidence,sourceMsgId:i.source_msg_id,speaker:'user',subject:'owner',origin:'owner_quote'});
        }
      }
    }
    const nextExpiry = result.reduce((min, e) => (
      typeof e.validUntil === 'number' && Number.isFinite(e.validUntil) && e.validUntil > now
        ? Math.min(min, e.validUntil)
        : min
    ), now + 15_000);
    this.evidenceCache = { key: cacheKey, expiresAt: nextExpiry, items: result };
    return result;
  }

  chatPrompt(base:string,owner:{accountId:string;role:string},text:string,previousUser='',preview=false,now=Date.now()) {
    // Ellipsis can inherit the preceding subject inside a room. A new request starts a new selection.
    const reference = /^(?:那[它他她这]|[它他她]呢|这个呢|那个呢|继续刚才|接着刚才|再说说这个)/u.test(text.trim()) ? previousUser : '';
    const facts = this.evidence(owner.accountId, now);
    const selected = [
      ...facts.filter(f=>positiveHit(text,f)),
      ...facts.filter(f=>!positiveHit(text,f) && reference && positiveHit(reference,f)),
    ];
    const lines:string[]=[];
    const included:{e:Evidence;line:string}[]=[];
    let chars=0;
    for (const e of selected) {
      const line=e.kind==='assistant-promise' ? '小可当时的承诺 '+JSON.stringify(e.quote)
        : '主人已核实的信息 '+JSON.stringify({主题:e.topic,内容:e.value,...(e.scopeLabel?{有效范围:e.scopeLabel}:{})});
      if (chars+line.length>300 || lines.includes(line)) continue;
      included.push({e,line});lines.push(line);chars+=line.length;
      if (included.length===2) break;
    }
    const prompt=assembleSystemPrompt(base,null,owner,null,null,null,null,null,
      {skipInjectReceipt:preview,personalMemory:{lines,ids:included.flatMap(({e})=>e.id?[e.id]:[])}});
    // The assembler may fall back to the base prompt, e.g. when the profile store is unavailable.
    const actual=included.filter(({line})=>prompt.includes(line)).map(({e})=>e);
    return {prompt,memoryIds:actual.map(evidenceId),sourceIds:actual.flatMap(e=>e.sourceMsgId?[e.sourceMsgId]:[])};
  }

  answer(owner:string,text:string,store:boolean,used?:Map<string,Evidence>,opts?:{room?:string;now?:number}):string|undefined {
    if (!asksForMemory(text)) return;
    if (!store) return '这次是临时对话，我没有读取你的长期记忆。';
    const now = opts?.now ?? Date.now();
    const facts = this.evidence(owner, now);
    const localUsed = used ?? new Map<string,Evidence>();
    const recordRoom = (reply:string) => {
      if (opts?.room && localUsed.size) {
        if (this.lastRecalledByRoom.size >= 100) this.lastRecalledByRoom.delete(this.lastRecalledByRoom.keys().next().value!);
        this.lastRecalledByRoom.set(opts.room, [...localUsed.values()]);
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
        const last = this.lastRecalledByRoom.get(opts.room);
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
