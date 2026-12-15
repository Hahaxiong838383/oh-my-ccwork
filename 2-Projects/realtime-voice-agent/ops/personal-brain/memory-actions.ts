import type {CueReceipt} from './cue-scenes.js';
import {createHash, randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isCrisisContent} from './p003/memory-safety-filter.js';

export type FactScope = {
  scopeLabel?: string;
  validFrom?: number | null;
  validUntil?: number | null;
  endCondition?: string;
};
export type Fact = {
  kind:'name'|'preference'|'fact';
  topic:string;
  value:string;
  quote:string;
  speaker?:'user'|'assistant'|'system';
  subject?:string;
  scope?:FactScope;
};
export type Target = {topic:string; kind?:Fact['kind']; itemId?:string; factId?:string};
export type MemoryCommand =
  | {op:'set'; facts:Fact[]; targetFactId?:string}
  | {op:'forget'; target:Target}
  | {op:'update_fuzzy'; newValue:string; filterHint?:string; quote:string}
  | {op:'scope_set'; topic:string; kind?:Fact['kind']; scope:FactScope; quote:string}
  | {op:'expire_condition'; condition:string; quote:string}
  | {op:'clarify'; text:string};
export type ApplyOptions = {requestId?:string; now?:number};
type RecallVersion = {version:string; rawId?:string; sourceId?:string; kind:string; topic:string};
type Chat = {role:'user'|'assistant'; content:string};
type DisambiguationCandidate = {id:string; kind:Fact['kind']; topic:string; value:string};
type PendingDisambiguation = {
  op:'update'|'forget';
  newValue?:string;
  candidates:DisambiguationCandidate[];
  expiresAt:number;
};

const clarify = (text:string): MemoryCommand => ({op:'clarify', text});
const clean = (s:string) => s.trim().replace(/[。．.!！]+$/u,'').trim();
const nameTopic = /^(?:昵称|名字|称呼|怎么称呼我|叫什么名字)$/u;
const privateValue = /(?:密钥|口令|密码|银行卡|身份证|API\s*key|access.token)|[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu;
const quoted = /[「」『』“”"‘’]|(?:如果|要是|假设|假如|举个例子|打个比方|他(?:曾经)?说|她(?:曾经)?说|我没(?:有)?说过|我没有让你|我没让你|并非要你|不要记住|别记住|不要忘|别忘|请问|是否|能否|还记得|记不记得|有没有说过|忘了吗|忘了没|[?？]|[吗么][。！!\s]*$)/u;
const thirdPartySubject = /^(?:我(?:的)?(?:朋友|同事|同学|家人|爸|妈|爸爸|妈妈|哥|姐|弟|妹|爱人|伴侣|老婆|老公|孩子|儿子|女儿|老板|领导|老师|邻居|室友|表哥|表姐|闺蜜)|朋友|同事|同学|小说(?:里的|中的)?人物|故事(?:里的|中的)?人物|角色|他|她|别人|人家)/u;
const keyOK = (v:string, max=30) => v.length>0 && v.length<=max &&
  !/[，,。；;？?！!：:、\n<>\[\]{}/\\]/u.test(v) && !/^(?:什么|这个|那个|它|他|她|全部|所有|一切|这些|这件事|那件事|这条|那条)$/u.test(v);
const directFact = (kind:Fact['kind'],topic:string,value:string,quote:string,scope?:FactScope): Fact =>
  ({kind,topic,value,quote,speaker:'user',subject:'owner',...(scope?{scope}:{})});

const CN_NUM: Record<string, number> = {一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10};
function parseSmallCount(raw:string): number|undefined {
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw in CN_NUM) return CN_NUM[raw];
  if (raw.startsWith('十') && raw.length===2 && raw[1] in CN_NUM) return 10+CN_NUM[raw[1]];
  return undefined;
}

function buildScope(rawLabel:string, now=Date.now()): FactScope {
  const normalized = rawLabel.replace(/^(?:仅限?|只在?|只限)/u,'').trim();
  const scopeLabel = rawLabel.startsWith('仅') ? rawLabel : '仅'+normalized;
  let endCondition = '';
  let validUntil: number|null = null;
  if (/出差/u.test(normalized)) endCondition = '出差结束';
  else if (/旅行|旅游/u.test(normalized)) endCondition = '旅行结束';
  else if (/休假|假期/u.test(normalized)) endCondition = '假期结束';
  else if (/住院/u.test(normalized)) endCondition = '出院';
  else if (/^(?:今天|今晚)$/u.test(normalized)) {
    const d = new Date(now);
    d.setHours(23,59,59,999);
    validUntil = d.getTime();
    endCondition = '今天结束';
  } else if (/^(?:本周|这周)$/u.test(normalized)) {
    const d = new Date(now);
    const daysLeft = (7 - d.getDay()) % 7;
    d.setDate(d.getDate() + daysLeft);
    d.setHours(23,59,59,999);
    validUntil = d.getTime();
    endCondition = '本周结束';
  } else {
    const m = /^未来([一二两三四五六七八九十\d]+)天$/u.exec(normalized);
    const n = m ? parseSmallCount(m[1]) : undefined;
    if (n && n > 0 && n <= 90) {
      validUntil = now + n * 86_400_000;
      endCondition = `未来${n}天到期`;
    }
  }
  return {scopeLabel, validFrom: now, validUntil, endCondition};
}

function extractScopeFromText(text:string): {body:string; scope?:FactScope} {
  const scopeAtom = '(?:仅限?|只在?|只限)?(?:出差期间|旅行期间|旅游期间|休假期间|假期期间|住院期间|本周|这周|今天|今晚|未来[一二两三四五六七八九十\\d]+天)';
  const prefixRe = new RegExp(`^(${scopeAtom})[,，、\\s]+(.+)$`, 'u');
  const prefixTight = new RegExp(`^(${scopeAtom})(我.+|不.+|早.+|晚.+)$`, 'u');
  const suffixRe = new RegExp(`^(.+?)[,，;；。\\s]*(${scopeAtom})(?:有效|生效|算|就行)?(?:[,，;；。\\s]*(?:回家|结束|回来|过后|之后)(?:就)?(?:算了|取消|恢复|不用了))?$`, 'u');
  const trailingStop = /[,，;；。\s]*(?:回家|出差结束|回来|旅行结束|假期结束)(?:就)?(?:算了|取消|恢复|不用了)$/u;

  let body = text.trim();
  let scopeRaw = '';
  const pm = prefixRe.exec(body) ?? prefixTight.exec(body);
  if (pm) {
    scopeRaw = pm[1];
    body = pm[2].trim();
  } else {
    const sm = suffixRe.exec(body);
    if (sm) {
      body = sm[1].trim();
      scopeRaw = sm[2];
    }
  }
  let endNote = '';
  if (trailingStop.test(body)) {
    const m = trailingStop.exec(body)!;
    endNote = m[0];
    body = body.slice(0, m.index).trim();
  }
  if (!scopeRaw) return {body: text.trim()};
  const scope = buildScope(scopeRaw);
  if (endNote && /回家/u.test(endNote) && !scope.endCondition) scope.endCondition = '回家';
  return {body, scope};
}

function preference(text:string): {topic:string; value:string; selfAsserted:boolean}|undefined {
  if (thirdPartySubject.test(text)) return;
  const selfAsserted = /^(?:我自己|我本人|本人)/u.test(text);
  const m=/^(?:我自己|我本人|本人|我)?(?:其实|现在|以后|从今以后|还是|已经|又|重新|开始|最)*(不喜欢|不爱吃|不爱喝|不吃|不喝|喜欢上|喜欢|爱吃|爱喝)(?:吃|喝)?(.+?)了?$/u.exec(text);
  if (!m) return;
  const topic=m[2];
  if (!keyOK(topic) || /(?:但是|不过|其实|原先|以前|后来|现在|你说|还是说|的话|以及|或者|还是|还有|应该|可能|好像)/u.test(topic)) return;
  return {topic, value:m[1].startsWith('不')?'不喜欢':'喜欢', selfAsserted};
}

const timeValueRe = /^(?:下?周[一二三四五六日天]|下?星期[一二三四五六日天]|明天|后天|大后天|\d{1,2}月\d{1,2}[日号](?:[上下]午|晚上|早上)?(?:\d{1,2}点(?:\d{1,2}分|半)?)?)$/u;
const commitmentTopicRe = /(?:约定|预约|安排|聚餐|会议|日程|看牙|牙医|理发|体检|吃饭|见面|开会)/u;

function setClause(clause:string, explicit:boolean, scope?:FactScope): Fact|undefined {
  if (thirdPartySubject.test(clause)) return;
  const s=clause.trim().replace(/^(?:但(?:是)?|不过)?(?:我(?:自己|本人)?|本人)?(?:其实|现在|以后|从今以后)?(?:请)?/u,'');
  let m=/^(?:叫我|称呼我(?:为)?)(.+)$/u.exec(s);
  if (!m && explicit) m=/^(?:我叫|名字叫|名字是|昵称是|昵称叫)(.+)$/u.exec(clause.replace(/^我的/u,''));
  if (m && keyOK(m[1],18)) return directFact('name','称呼',m[1],clause,scope);
  const pref=preference(clause.trim().replace(/^(?:但(?:是)?|不过)?(?:其实|现在|以后|从今以后)?(?:请)?/u,''));
  if (pref) return directFact('preference',pref.topic,pref.value,clause,scope);
  m=/^(?:请)?(?:把|将)?我(?:的)([\p{L}\p{N}]{1,16}?)(改为|改成|改叫|换成|其实是|现在是|就是|是|叫)(.+)$/u.exec(clause);
  if (m && (explicit || /改|换|其实是|现在是/u.test(m[2]) || /^(?:暗号|昵称|生日|出生日期|居住地|性别)$/u.test(m[1])) && keyOK(m[3],50)) {
    const topic=m[1],value=m[3];
    if (nameTopic.test(topic)) return directFact('name','称呼',value,clause,scope);
    return directFact('fact',topic,value,clause,scope);
  }
  if (explicit) {
    // Support explicit commitments like “记住，理发约定是周二” or “记住，周二和老张吃饭”.
    m=/^([\p{L}\p{N}]{1,16}?(?:约定|预约|安排|聚餐|会议|日程))(?:定在|改到|改为|改成|在|是)(.+)$/u.exec(clause);
    if (m && keyOK(m[1],20) && keyOK(m[2],30)) return directFact('fact',m[1],m[2],clause,scope);
    m=/^(下?周[一二三四五六日天]|下?星期[一二三四五六日天]|明天|后天|\d{1,2}月\d{1,2}[日号])(?:去|要|有)?([\p{L}\p{N}]{2,16})$/u.exec(clause);
    if (m && keyOK(m[2],20)) {
      const topic = commitmentTopicRe.test(m[2]) ? m[2] : m[2]+'约定';
      return directFact('fact',topic,m[1],clause,scope);
    }
    if ((m=/^我(?:现在)?住在(.+)$/u.exec(clause)) && keyOK(m[1])) return directFact('fact','居住地',m[1],clause,scope);
  }
  if (scope && /^(?:早起|早睡|清淡饮食|不喝咖啡|喝美式|少吃辣|多喝水)$/u.test(s)) {
    return directFact('preference',s,'喜欢',clause,scope);
  }
}

/** Parse only an affirmative personal instruction. A question or quoted example cannot change memory. */
export function parseMemoryCommand(input:string): MemoryCommand|undefined {
  const t=clean(input.normalize('NFKC')).replace(/^(?:小可[,，、\s]*)?/u,'');
  if (!t || t.length>250) return;
  if (/^(?:请(?:你)?|麻烦你)?(?:这句(?:话)?|这件事)?(?:请)?(?:不要|别|不用)(?:再)?(?:保存|记住|记下|记录|记着|记这|记我)/u.test(t))
    return clarify('好，这句话不会写进长期记忆。');
  if (quoted.test(t)) {
    if (/^(?:请(?:你)?)?(?:记住|记下|更正|纠正)/u.test(t))
      return clarify('这句话里有假设、引用或疑问，我没有把它记成你的事实。');
    return;
  }
  if (thirdPartySubject.test(t)) return;

  // Voice expiry of a scoped condition, e.g. “出差结束了” / “我出差回来了”.
  const expireMatch = /^(?:我)?(出差|旅行|旅游|休假|假期)(?:已经)?(?:结束了|回来了|结束了，.*|回来了，.*)$/u.exec(t);
  if (expireMatch) return {op:'expire_condition', condition:expireMatch[1], quote:input.trim()};

  // Retroactively scope an existing preference or fact: “把喝美式限定为仅出差期间”.
  const scopeUpdate = /^(?:请(?:你)?|麻烦你|帮我)?(?:把|将)(?:我的)?(.+?)(?:这条)?(?:偏好|喜好|习惯|记录|事实)?(?:限定为|限制为|设为|设置为|改为|改成|只在)(仅限?(?:出差期间|旅行期间|旅游期间|休假期间|假期期间|住院期间|本周|这周|今天|今晚|未来[一二两三四五六七八九十\d]+天)|(?:出差期间|旅行期间|旅游期间|休假期间|假期期间|住院期间|本周|这周|今天|今晚|未来[一二两三四五六七八九十\d]+天))(?:有效|生效)?$/u.exec(t);
  if (scopeUpdate) {
    const rawTopic = scopeUpdate[1].trim()
      .replace(/^(?:我)?(?:喜欢吃|喜欢喝|不喜欢吃|不喜欢喝|不喜欢|喜欢|爱吃|爱喝|不吃|不喝)/u,'')
      .replace(/(?:的)?(?:偏好|喜好|习惯)$/u,'').trim();
    if (keyOK(rawTopic)) {
      const kind: Fact['kind']|undefined = /偏好|喜好|喜欢|不吃|不喝|爱吃|爱喝/u.test(scopeUpdate[1]) ? 'preference' : undefined;
      return {op:'scope_set', topic:rawTopic, kind, scope:buildScope(scopeUpdate[2]), quote:input.trim()};
    }
  }

  // Fuzzy commitment/date update: “改周四” / “改成周四” / “把约定改成周四” / “改成周四，只改理发那个约定”.
  const fuzzy1 = /^(?:请(?:你)?|麻烦你|帮我)?(?:把(?:那个|这个|刚才那个|之前的?)?(?:约定|预约|安排|时间)?)?(?:改到|改为|改成|换到|换成|调到|调成|改)(下?周[一二三四五六日天]|下?星期[一二三四五六日天]|明天|后天|大后天|\d{1,2}月\d{1,2}[日号])(?:[,，、\s]*(?:只改|仅改|改的是|指的是)?(.+))?$/u.exec(t);
  if (fuzzy1 && timeValueRe.test(fuzzy1[1])) {
    const hint = fuzzy1[2]?.replace(/^(?:刚才|那个|这个|我的)/u,'').replace(/(?:那个|这个)?(?:约定|预约|安排|一条|那条|这条)$/u,'').trim();
    return {op:'update_fuzzy', newValue:fuzzy1[1], filterHint:hint || undefined, quote:input.trim()};
  }
  const fuzzy2 = /^(?:请(?:你)?|麻烦你|帮我)?(?:只改|把|将)(?:刚才那个|那个|这个)?(.+?)(?:那个|这个)?(?:改到|改为|改成|换到|换成|调到|调成)(下?周[一二三四五六日天]|下?星期[一二三四五六日天]|明天|后天|大后天|\d{1,2}月\d{1,2}[日号])$/u.exec(t);
  if (fuzzy2 && !/^我(?:的)?/u.test(fuzzy2[1]) && keyOK(fuzzy2[1],24)) {
    const hint = fuzzy2[1].replace(/^(?:刚才|那个|这个|我的)/u,'').trim();
    return {op:'update_fuzzy', newValue:fuzzy2[2], filterHint:hint && !/^(?:约定|预约|安排|时间)$/u.test(hint) ? hint : undefined, quote:input.trim()};
  }

  const f=/^(?:请(?:你)?|麻烦你|帮我|你)?\s*(?:忘掉|忘了|忘记|别再记着|删除(?:关于)?|清除(?:关于)?)\s*(.+)$/u.exec(t)
    ?? /^(?:请(?:你)?|麻烦你|帮我|你)?\s*把(.+?)(?:给)?(?:忘掉|忘了|忘记|删掉|删除|清除)(?:吧|一下)?$/u.exec(t);
  if (f) {
    const clause=f[1].split(/[,，;；。]|(?:我希望|以后)?(?:以后)?不再保存|以后别再记/u)[0].trim().replace(/(?:吧|呗)$/u,'');
    const kind:Target['kind']=/口味|忌口|喜好|偏好|(?:不喜欢|不爱吃|不吃|喜欢吃)/u.test(clause)?'preference':undefined;
    let topic=clause.replace(/^(?:关于我的|我关于|关于我|关于|我对|我(?:的)?)/u,'')
      .replace(/^(?:以前|之前|曾经)?(?:不喜欢吃|喜欢吃|不喜欢|不爱吃|不吃|喜欢|爱吃)/u,'')
      .replace(/(?:的)?(?:有关|相关)?(?:的)?(?:那条|这条|那个|这个|那段|这段)?(?:口味|忌口|喜好|偏好|个人)?(?:记录|记忆|事情|这件事|那件事|偏好)$/u,'')
      .replace(/(?:这件事|那件事|这个事|的事)$/u,'').trim();
    if (/^(?:你给我的|我的|以前的|之前的)/u.test(topic)) topic=topic.replace(/^(?:你给我的|我的|以前的|之前的)/u,'');
    if (nameTopic.test(topic)) return {op:'forget',target:{topic:'称呼',kind:'name'}};
    if (!keyOK(topic) || (topic.length<2 && !kind) || /所有|全部|每件事|一切/u.test(topic))
      return clarify('你想让我忘掉哪一件事？说出具体的称呼、偏好或记忆内容就好。');
    return {op:'forget', target:{topic,kind}};
  }
  const prefix=/^(?:请(?:你)?|麻烦你|帮我)?(?:记住|记一下|记下|记着|更正(?:一下)?|纠正(?:一下)?|纠正记录|改正(?:一下)?)[,，:：、\s]*/u.exec(t);
  if (isCrisisContent(t) || privateValue.test(t))
    return prefix?clarify('这条内容不会保存为长期记忆。'):undefined;
  const rawBody=(prefix?t.slice(prefix[0].length):t)
    .replace(/^(?:我(?:的)?(?:口味|喜好|偏好|口味偏好)(?:变了|改变了|有变化了)|我改主意了|我改口了|我之前说错了)[,，。:：\s]*/u,'');
  const {body, scope} = extractScopeFromText(rawBody);
  const correction=body.replace(/[,，。;；\s]*(?:请|麻烦)?(?:你)?(?:把|将)我(?:的)?(?:口味|喜好|偏好)(?:记对|改过来|改一下|更新一下|改一下记录|纠正一下)(?:吧)?$/u,'').replace(/[,，。;；\s]*(?:从今往后|今后|以后|往后)(?:可以|也可以|请|就)?(?:再)?(?:给我推荐|推荐给我|推荐)(?:它|了|吧)?$/u,'');
  const fieldChange=/^(?:请)?(?:把|将)?(?:我的)([\p{L}\p{N}]{1,16}?)(?:原来是|以前是|不是|从)([^,，。;；]+?)[,，。;；\s]*(?:现在是|改为|改成|换成|而是|是)(.+)$/u.exec(body);
  if (fieldChange && keyOK(fieldChange[3],50)) {
    const topic=fieldChange[1], value=fieldChange[3];
    return {op:'set',facts:[directFact(nameTopic.test(topic)?'name':'fact',nameTopic.test(topic)?'称呼':topic,value,input.trim(),scope)]};
  }
  const swap=/^(?:我)?(?:以前|之前|原来|过去|原本)([^,，。;；]+?)[,，。;；\s]*(?:但(?:是)?|不过)?(?:我)?(?:现在|目前|如今)(.+)$/u.exec(correction);
  if (swap) {
    const before=preference(swap[1]);
    if (before) {
      const s=swap[2].replace(/^(?:已经|又|重新|开始)/u,'');
      const after=preference(s);
      const same=/^(不喜欢|不爱吃|不吃|喜欢|爱吃)(?:吃)?(?:它)?了?$/u.exec(s);
      const value=same?(same[1].startsWith('不')?'不喜欢':'喜欢'):after?.value;
      if (value && (same || after?.topic===before.topic))
        return {op:'set',facts:[directFact('preference',before.topic,value,input.trim(),scope)]};
    }
  }
  const clauses=body.split(/[,，;；。]|(?:并且|而且)(?=我)|(?<=.)(?=我(?:自己|本人)?(?:最)?(?:不喜欢|不爱吃|不吃|喜欢吃|爱吃)|以后(?:都)?(?:请)?(?:不要|别)(?:再)?(?:给我)?推荐)/u)
    .map(c=>c.trim()).filter(Boolean);
  const facts:Fact[]=[];
  for(const clause of clauses) {
    const previous=facts.at(-1);
    const recommendation=/^(?:以后(?:都)?)?(?:请)?(?:不要|别|不用)(?:再)?(?:给我)?推荐(.*)$/u.exec(clause);
    if (previous?.kind==='preference' && previous.value==='不喜欢' && recommendation) {
      const item=recommendation[1];
      if (!item || /^(?:了|给我|它|它了)$/u.test(item) || item===previous.topic ||
          /^(?:含有?|带有?|加了?).+(?:的)?(?:零食|菜品|食物|东西)$/u.test(item) && item.includes(previous.topic)) continue;
    }
    const fact=setClause(clause,!!prefix,scope);
    if (!fact || (!prefix && !scope && fact.kind==='preference' && !/^(?:我(?:自己|本人)|本人|(?:我)?(?:现在|又|重新|已经|最))/u.test(clause))) {
      return prefix?clarify('你想让我记住或改正哪件事？可以说“我的暗号是星灯”或“我现在喜欢香菜了”。'):undefined;
    }
    if (!input.includes(fact.quote)) fact.quote=input.trim();
    facts.push(fact);
  }
  if (facts.length && facts.length<=4) return {op:'set',facts};
  if (prefix) return clarify('请把要记住的称呼、偏好或事实说具体一点。');
}

type Interest = {value:string; source_msg_id?:string; last_updated?:number; [key:string]:unknown};
type Profile = {nickname:string; preferred_address:string; interests:string; recent_emotion:string; personality_notes:string;
  birthday:string;gender:string;age_years:number|null};
const factText = (f:Fact) => {
  const core = f.kind==='name'?'称呼你为'+f.value:f.kind==='preference'? f.value+f.topic : f.topic+'是'+f.value;
  return f.scope?.scopeLabel ? `${core}（${f.scope.scopeLabel}）` : core;
};
const legacyFactId = (accountId:string, kind:string, topic:string) =>
  'fact-' + createHash('sha256').update(JSON.stringify([accountId, kind, topic])).digest('hex').slice(0, 16);

/** Single-owner private service. Daily persona stores are initialized before this adapter. */
export class PersonalMemoryActions {
  private db:DatabaseSync;
  private readonly sharedDb:boolean;
  private readonly owner:string;
  private readonly recallVersions?:()=>RecallVersion[];
  private readonly pendingDisambiguation = new Map<string, PendingDisambiguation>();

  constructor(dataDir:string,owner:string,recallVersions?:()=>RecallVersion[],sharedDb?:DatabaseSync) {
    this.owner=owner;
    this.recallVersions=recallVersions;
    this.sharedDb=Boolean(sharedDb);
    this.db=sharedDb ?? new DatabaseSync(join(dataDir,'profile.sqlite'));
    const attached = this.db.prepare('PRAGMA database_list').all() as {name?:string}[];
    if (!attached.some(d => d.name === 'dialogs')) {
      this.db.prepare('ATTACH DATABASE ? AS dialogs').run(join(dataDir,'conversations.sqlite'));
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS personal_memory_fact(
        account_id TEXT NOT NULL,kind TEXT NOT NULL,topic TEXT NOT NULL,value TEXT NOT NULL,
        source_quote TEXT NOT NULL,source_msg_id TEXT NOT NULL,updated_at INTEGER NOT NULL,
        PRIMARY KEY(account_id,kind,topic));
      CREATE TABLE IF NOT EXISTS personal_memory_fact_meta(
        account_id TEXT NOT NULL,kind TEXT NOT NULL,topic TEXT NOT NULL,
        fact_id TEXT NOT NULL,speaker TEXT NOT NULL DEFAULT 'user',subject TEXT NOT NULL DEFAULT 'owner',
        scope_label TEXT NOT NULL DEFAULT '',valid_from INTEGER,valid_until INTEGER,
        end_condition TEXT NOT NULL DEFAULT '',scope_status TEXT NOT NULL DEFAULT 'active',
        PRIMARY KEY(account_id,kind,topic));
      CREATE UNIQUE INDEX IF NOT EXISTS personal_memory_fact_meta_id ON personal_memory_fact_meta(account_id,fact_id);
      CREATE TABLE IF NOT EXISTS personal_fact_tombstone(
        id TEXT PRIMARY KEY,account_id TEXT NOT NULL,kind TEXT NOT NULL,topic TEXT NOT NULL,
        value_text TEXT NOT NULL DEFAULT '',revoked_at INTEGER NOT NULL,reason TEXT NOT NULL DEFAULT 'forget');
      CREATE INDEX IF NOT EXISTS personal_tombstone_acct ON personal_fact_tombstone(account_id,revoked_at DESC);
      CREATE TABLE IF NOT EXISTS personal_memory_idempotency(
        account_id TEXT NOT NULL,request_id TEXT NOT NULL,reply_id TEXT NOT NULL,reply_text TEXT NOT NULL,
        fact_ids_json TEXT NOT NULL DEFAULT '[]',created_at INTEGER NOT NULL,
        PRIMARY KEY(account_id,request_id));
      CREATE TABLE IF NOT EXISTS personal_memory_boundary(account_id TEXT PRIMARY KEY, cut INTEGER NOT NULL);`);
    // Before granular invalidation was introduced, a single cut suppressed all earlier context.
    // Capture the old boundary once: pre-upgrade erasures have no source-level audit trail.
    this.db.exec(`CREATE TABLE IF NOT EXISTS personal_legacy_boundary(account_id TEXT PRIMARY KEY, cut INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS personal_history_mask(account_id TEXT NOT NULL, msg_id TEXT NOT NULL,PRIMARY KEY(account_id,msg_id));
      CREATE TABLE IF NOT EXISTS personal_turn_recall(account_id TEXT NOT NULL, reply_msg_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('model','direct')),memory_ids TEXT NOT NULL, source_ids TEXT NOT NULL,
        PRIMARY KEY(account_id,reply_msg_id));`);
    this.db.prepare('INSERT OR IGNORE INTO personal_legacy_boundary VALUES(?,?)').run(owner,this.revision);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const hadRetirementLedger=this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='personal_whitebox_retired'").get();
      this.db.exec(`CREATE TABLE IF NOT EXISTS personal_turn_trace(
        account_id TEXT NOT NULL,session_id TEXT NOT NULL,reply_id TEXT NOT NULL,user_id TEXT NOT NULL,
        voice_turn INTEGER,route TEXT NOT NULL,style TEXT,PRIMARY KEY(account_id,reply_id));
        CREATE INDEX IF NOT EXISTS personal_trace_voice_turn ON personal_turn_trace(account_id,session_id,voice_turn)
          WHERE voice_turn IS NOT NULL;
        CREATE TABLE IF NOT EXISTS personal_whitebox_retired(account_id TEXT NOT NULL,msg_id TEXT NOT NULL,PRIMARY KEY(account_id,msg_id))`);
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('personal_turn_trace') WHERE name='cue_json'").get())
        this.db.exec('ALTER TABLE personal_turn_trace ADD COLUMN cue_json TEXT');
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('personal_turn_trace') WHERE name='model_json'").get())
        this.db.exec('ALTER TABLE personal_turn_trace ADD COLUMN model_json TEXT');
      // Pre-upgrade masks did not distinguish a newly written fact from an erased source.
      if (!hadRetirementLedger) this.db.exec('INSERT OR IGNORE INTO personal_whitebox_retired SELECT account_id,msg_id FROM personal_history_mask');
      this.db.exec('COMMIT');
    } catch (err) {this.db.exec('ROLLBACK');throw err;}
  }

  recordTrace(room:string,userId:string,replyId:string,route:string,voiceTurn:number|null,style:string|null,model?:import('./providers.js').PersonalModelReceipt) {
    this.db.prepare('INSERT INTO personal_turn_trace(account_id,session_id,user_id,reply_id,route,voice_turn,style,model_json) VALUES(?,?,?,?,?,?,?,?)')
      .run(this.owner,room,userId,replyId,route,voiceTurn,style,model ? JSON.stringify(model) : null);
  }

  lastRoute(room:string) {
    const turn=this.db.prepare(`SELECT t.route,t.model_json FROM dialogs.conversation c
      LEFT JOIN personal_turn_trace t ON c.account_id=t.account_id AND c.session_id=t.session_id AND c.id=t.reply_id
      WHERE c.account_id=? AND c.session_id=? AND c.role='assistant'
      ORDER BY c.ts DESC,c.rowid DESC LIMIT 1`).get(this.owner,room);
    if(!turn) return null;
    const model:import('./providers.js').PersonalModelReceipt|null=turn.model_json ? JSON.parse(String(turn.model_json)) : null;
    return { route:turn.route===null ? null : String(turn.route), model };
  }

  recordCue(room:string,replyId:string,cue:CueReceipt) {
    this.db.prepare('UPDATE personal_turn_trace SET cue_json=? WHERE account_id=? AND session_id=? AND reply_id=?')
      .run(JSON.stringify(cue),this.owner,room,replyId);
  }

  recordRecall(replyId:string, selection?:{memoryIds:string[];sourceIds:string[]},direct=false) {
    this.db.prepare('INSERT INTO personal_turn_recall(account_id,reply_msg_id,mode,memory_ids,source_ids) VALUES(?,?,?,?,?)')
      .run(this.owner,replyId,selection && !direct?'model':'direct',JSON.stringify(selection?.memoryIds??[]),JSON.stringify(selection?.sourceIds??[]));
  }

  get revision():number {
    return Number(this.db.prepare('SELECT cut FROM personal_memory_boundary WHERE account_id=?').get(this.owner)?.cut??0);
  }
  filterSnapshot<T extends {ts:number;id?:string}>(rows:T[]):T[] {
    const legacy=this.db.prepare('SELECT cut FROM personal_legacy_boundary WHERE account_id=?').get(this.owner)!;
    const hidden=this.db.prepare('SELECT 1 FROM personal_history_mask WHERE account_id=? AND msg_id=?');
    return rows.filter(row=>row.id ? row.ts>Number(legacy.cut) && !hidden.get(this.owner,row.id) : row.ts>this.revision);
  }

  clearRoomPending(room:string): void {
    this.pendingDisambiguation.delete(room);
  }

  private activeFacts(now=Date.now()): (DisambiguationCandidate & {scopeLabel:string; validUntil:number|null; endCondition:string; scopeStatus:string})[] {
    const rows = this.db.prepare(`SELECT f.kind,f.topic,f.value,
      m.fact_id,COALESCE(m.scope_label,'') AS scope_label,m.valid_until,
      COALESCE(m.end_condition,'') AS end_condition,COALESCE(m.scope_status,'active') AS scope_status
      FROM personal_memory_fact f
      LEFT JOIN personal_memory_fact_meta m ON m.account_id=f.account_id AND m.kind=f.kind AND m.topic=f.topic
      WHERE f.account_id=? ORDER BY f.updated_at DESC`).all(this.owner) as {
        kind:Fact['kind']; topic:string; value:string; fact_id:string|null;
        scope_label:string; valid_until:number|null; end_condition:string; scope_status:string;
      }[];
    return rows
      .filter(r => r.scope_status !== 'expired' && (r.valid_until === null || now < r.valid_until))
      .map(r => ({
        id: r.fact_id ?? legacyFactId(this.owner, r.kind, r.topic),
        kind: r.kind,
        topic: r.topic,
        value: r.value,
        scopeLabel: r.scope_label,
        validUntil: r.valid_until,
        endCondition: r.end_condition,
        scopeStatus: r.scope_status,
      }));
  }

  private pickCandidate(input:string, candidates:DisambiguationCandidate[]): DisambiguationCandidate|undefined {
    const t = clean(input.normalize('NFKC')).replace(/^(?:小可[,，、\s]*)?/u,'');
    const ord = /(?:第([一二三四五六七八九十\d]+)(?:条|个|份|项)?|^([1-9])$)/u.exec(t);
    if (ord) {
      const n = parseSmallCount(ord[1] ?? ord[2]);
      if (n && n >= 1 && n <= candidates.length) return candidates[n - 1];
    }
    if (/^(?:前者|前面那个|第一个)$/u.test(t) && candidates.length >= 1) return candidates[0];
    if (/^(?:后者|后面那个|最后一个)$/u.test(t) && candidates.length >= 2) return candidates[candidates.length - 1];
    const stripped = t
      .replace(/^(?:请(?:你)?|麻烦你|帮我)?(?:只改|改|忘掉|忘了|忘记|选|选择|是|就改|把)/u,'')
      .replace(/(?:那个|这个|那条|这条|吧|呗|好了|就行|改成.+|改到.+|换成.+)$/u,'').trim();
    if (!stripped) return undefined;
    const exact = candidates.filter(c => c.topic === stripped || c.topic.replace(/约定|预约|安排/gu,'') === stripped);
    if (exact.length === 1) return exact[0];
    const partial = candidates.filter(c => c.topic.includes(stripped) || stripped.includes(c.topic) || stripped.includes(c.topic.replace(/约定|预约|安排/gu,'')));
    if (partial.length === 1) return partial[0];
    return undefined;
  }

  /** Resolve a room utterance, including pending multi-candidate disambiguation and fuzzy updates by fact ID. */
  resolveCommand(room:string, input:string, now=Date.now()): MemoryCommand|undefined {
    const pending = this.pendingDisambiguation.get(room);
    if (pending) {
      if (pending.expiresAt < now) {
        this.pendingDisambiguation.delete(room);
      } else {
        const t = clean(input.normalize('NFKC'));
        if (/^(?:取消|算了|不用改了|别改了|不改了|不用忘了)$/u.test(t)) {
          this.pendingDisambiguation.delete(room);
          return clarify('好的，已经取消这次修改。');
        }
        const chosen = this.pickCandidate(input, pending.candidates);
        if (chosen) {
          this.pendingDisambiguation.delete(room);
          if (pending.op === 'forget') {
            return {op:'forget', target:{factId:chosen.id, kind:chosen.kind, topic:chosen.topic}};
          }
          return {
            op:'set',
            targetFactId: chosen.id,
            facts: [directFact(chosen.kind, chosen.topic, pending.newValue!, input.trim())],
          };
        }
        // Clear stale disambiguation when the user moves on to an unrelated turn.
        this.pendingDisambiguation.delete(room);
      }
    }

    const cmd = parseMemoryCommand(input);
    if (!cmd) return undefined;

    if (cmd.op === 'update_fuzzy') {
      const all = this.activeFacts(now);
      const hint = cmd.filterHint?.trim();
      const matched = hint
        ? all.filter(c => c.topic.includes(hint) || hint.includes(c.topic) || c.topic.replace(/约定|预约|安排/gu,'').includes(hint))
        : all.filter(c => commitmentTopicRe.test(c.topic) || timeValueRe.test(c.value));
      if (!matched.length) return clarify('我没有找到要修改的相关约定，你可以说明具体是哪一条。');
      if (matched.length === 1) {
        const only = matched[0];
        return {op:'set', targetFactId:only.id, facts:[directFact(only.kind, only.topic, cmd.newValue, cmd.quote)]};
      }
      this.pendingDisambiguation.set(room, {
        op:'update',
        newValue: cmd.newValue,
        candidates: matched.map(({id,kind,topic,value}) => ({id,kind,topic,value})),
        expiresAt: now + 5 * 60_000,
      });
      const list = matched.map((c,i) => `${i+1}. ${c.topic}（当前是${c.value}）`).join('；');
      return clarify(`你有${matched.length}条相关记录：${list}。你想把哪一条改成${cmd.newValue}？`);
    }

    if (cmd.op === 'forget' && !cmd.target.factId && !cmd.target.itemId) {
      const all = this.activeFacts(now);
      const exact = all.filter(c => (!cmd.target.kind || c.kind === cmd.target.kind) && (c.topic === cmd.target.topic || c.value === cmd.target.topic));
      if (!exact.length) {
        const partial = all.filter(c => (!cmd.target.kind || c.kind === cmd.target.kind) && c.topic.includes(cmd.target.topic));
        if (partial.length > 1) {
          this.pendingDisambiguation.set(room, {
            op:'forget',
            candidates: partial.map(({id,kind,topic,value}) => ({id,kind,topic,value})),
            expiresAt: now + 5 * 60_000,
          });
          const list = partial.map((c,i) => `${i+1}. ${c.topic}（${c.value}）`).join('；');
          return clarify(`有${partial.length}条相关记录：${list}。你想忘掉哪一条？`);
        }
        if (partial.length === 1) {
          return {op:'forget', target:{factId:partial[0].id, kind:partial[0].kind, topic:partial[0].topic}};
        }
      }
    }

    return cmd;
  }

  // Only the immediately preceding, committed clock receipt can supply a calendar date.
  dateLabelCommand(room:string, input:string, now=Date.now()):MemoryCommand|undefined {
    const m=/^(?:就|请)?(?:把这一天)?(?:记作|记为|记成|算作)?(?:我的|我们的)?(入职纪念日|相识纪念日|结婚纪念日|项目启动日|毕业纪念日|搬家纪念日)[。！! ]*$/u.exec(input.trim());
    if (!m) return;
    const last=this.db.prepare(`SELECT c.text,t.route FROM dialogs.conversation c
      LEFT JOIN personal_turn_trace t ON t.account_id=c.account_id AND t.reply_id=c.id
      WHERE c.account_id=? AND c.session_id=? AND c.role='assistant' AND c.ts BETWEEN ? AND ?
      ORDER BY c.ts DESC,c.rowid DESC LIMIT 1`).get(this.owner,room,now-120_000,now);
    if (last?.route!=='clock' || typeof last.text!=='string') return;
    const date=/(\d{4}年\d{1,2}月\d{1,2}日)，星期[日一二三四五六]。你想把这一天记作什么日子？$/u.exec(last.text);
    if (date) return {op:'set',facts:[directFact('fact',m[1],date[1],input.trim())]};
  }

  replyHistory(room:string,workerHistory:Chat[],now=Date.now()):Chat[] {
    if (!workerHistory.length || (!this.revision && !/^pv-[a-f0-9]{32}$/.test(room))) return workerHistory;
    // Resolve the worker's unversioned text against authoritative, still-eligible turns in this room.
    return this.db.prepare(`SELECT c.role,c.text AS content FROM dialogs.conversation c
      WHERE c.account_id=? AND c.session_id=? AND c.ts>(SELECT cut FROM personal_legacy_boundary WHERE account_id=c.account_id)
        AND NOT EXISTS(SELECT 1 FROM personal_history_mask h WHERE h.account_id=c.account_id AND h.msg_id=c.id)
        AND NOT EXISTS(
          SELECT 1 FROM personal_memory_fact f
          JOIN personal_memory_fact_meta m ON m.account_id=f.account_id AND m.kind=f.kind AND m.topic=f.topic
          WHERE f.account_id=c.account_id AND f.source_msg_id=c.id
            AND (m.scope_status='expired' OR (m.valid_until IS NOT NULL AND m.valid_until<=?))
        )
      ORDER BY c.ts DESC,c.rowid DESC LIMIT ?`).all(this.owner,room,now,workerHistory.length).reverse() as unknown as Chat[];
  }
  private maskHistory(sourceIds:Set<string>,mentions:(text:string)=>boolean,versions:Map<string,Set<string>>) {
    // Keep raw transcripts viewable. Exclude the whole old exchange when a source, literal or
    // previously transmitted fact identifies it. This also catches paraphrased model replies.
    const turns=this.db.prepare(`SELECT c.id,c.session_id,c.role,c.text,t.source_ids,t.memory_ids
      FROM dialogs.conversation c LEFT JOIN personal_turn_recall t ON t.account_id=c.account_id AND t.reply_msg_id=c.id
      WHERE c.account_id=? ORDER BY c.session_id,c.rowid`).all(this.owner);
    const contextMask=this.db.prepare('INSERT OR IGNORE INTO personal_history_mask VALUES(?,?)');
    const evidenceMask=this.db.prepare('INSERT OR IGNORE INTO personal_whitebox_retired VALUES(?,?)');
    const hide=(id:typeof turns[number]['id'])=>{contextMask.run(this.owner,id);evidenceMask.run(this.owner,id);};
    for (const [index,turn] of turns.entries()) {
      const used=turn.memory_ids?JSON.parse(String(turn.memory_ids)) as string[]:[];
      const sources=turn.source_ids?JSON.parse(String(turn.source_ids)) as string[]:[];
      const linked=sources.some((id,i)=>sourceIds.has(id) && (!versions.has(id) || versions.get(id)!.has(used[i])));
      if (!sourceIds.has(String(turn.id)) && !mentions(String(turn.text)) && !linked) continue;
      hide(turn.id);
      const paired=turns[index+(turn.role==='user'?1:-1)];
      if (paired && paired.role!==turn.role && paired.session_id===turn.session_id) hide(paired.id);
    }
  }
  close():void { if (!this.sharedDb) this.db.close(); }

  /** Update scope/expiry metadata of an existing fact by factId (used by Console or tests). */
  setFactScope(factId:string, scope:FactScope & {scopeStatus?:'active'|'expired'}): boolean {
    const existing = this.activeFacts(0).find(f => f.id === factId) ?? (() => {
      const row = this.db.prepare(`SELECT f.kind,f.topic,f.value,m.fact_id FROM personal_memory_fact f
        LEFT JOIN personal_memory_fact_meta m ON m.account_id=f.account_id AND m.kind=f.kind AND m.topic=f.topic
        WHERE f.account_id=?`).all(this.owner) as {kind:Fact['kind']; topic:string; value:string; fact_id:string|null}[];
      return row.map(r => ({id: r.fact_id ?? legacyFactId(this.owner, r.kind, r.topic), kind:r.kind, topic:r.topic, value:r.value})).find(r => r.id === factId);
    })();
    if (!existing) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO personal_memory_fact_meta(account_id,kind,topic,fact_id,speaker,subject,scope_label,valid_from,valid_until,end_condition,scope_status)
        VALUES(?,?,?,?,'user','owner',?,?,?,?,?)
        ON CONFLICT(account_id,kind,topic) DO UPDATE SET
          scope_label=excluded.scope_label,
          valid_from=excluded.valid_from,
          valid_until=excluded.valid_until,
          end_condition=excluded.end_condition,
          scope_status=excluded.scope_status`)
        .run(
          this.owner, existing.kind, existing.topic, factId,
          scope.scopeLabel ?? '',
          scope.validFrom ?? Date.now(),
          scope.validUntil ?? null,
          scope.endCondition ?? '',
          scope.scopeStatus ?? 'active',
        );
      this.db.exec('COMMIT');
      return true;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  /**
   * Defense-in-depth against late async extraction: remove any extracted rows
   * whose source turn was masked or whose topic/value was tombstoned after the source turn.
   */
  purgeTombstonedAfterExtraction(): number {
    const tombstones = this.db.prepare('SELECT kind,topic,value_text,revoked_at FROM personal_fact_tombstone WHERE account_id=?')
      .all(this.owner) as {kind:string; topic:string; value_text:string; revoked_at:number}[];
    if (!tombstones.length && !this.db.prepare('SELECT 1 FROM personal_whitebox_retired WHERE account_id=? LIMIT 1').get(this.owner)) return 0;
    let purged = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const items = this.db.prepare(`SELECT m.id,m.type,m.content,m.source,m.source_msg_id,m.created_at,c.ts AS source_ts
        FROM memory_item m LEFT JOIN dialogs.conversation c ON c.id=m.source_msg_id AND c.account_id=m.account_id
        WHERE m.account_id=? AND m.source!='personal-owner'`).all(this.owner) as {
          id:string; type:string; content:string; source:string; source_msg_id:string; created_at:number; source_ts:number|null;
        }[];
      const isRetired = this.db.prepare('SELECT 1 FROM personal_whitebox_retired WHERE account_id=? AND msg_id=?');
      for (const item of items) {
        const retired = item.source_msg_id && !!isRetired.get(this.owner, item.source_msg_id);
        const ts = item.source_ts ?? item.created_at;
        const hitTombstone = tombstones.some(t => ts <= t.revoked_at && (
          item.content.includes(t.topic) || (t.value_text.length > 1 && item.content.includes(t.value_text))
        ));
        if (retired || hitTombstone) {
          this.db.prepare('DELETE FROM memory_item WHERE id=? AND account_id=?').run(item.id, this.owner);
          purged++;
        }
      }
      const profile = this.db.prepare('SELECT interests FROM family_member WHERE account_id=?').get(this.owner) as {interests?:string}|undefined;
      if (profile?.interests) {
        const interests = JSON.parse(profile.interests) as Interest[];
        const turnTs = this.db.prepare('SELECT ts FROM dialogs.conversation WHERE account_id=? AND id=?');
        const activePref = this.db.prepare("SELECT 1 FROM personal_memory_fact WHERE account_id=? AND kind='preference' AND topic=? AND value='喜欢'");
        const keep = interests.filter(i => {
          if (activePref.get(this.owner, i.value)) return true;
          if (i.source_msg_id && isRetired.get(this.owner, i.source_msg_id)) return false;
          const srcTs = i.source_msg_id ? Number(turnTs.get(this.owner, i.source_msg_id)?.ts ?? i.last_updated ?? 0) : Number(i.last_updated ?? 0);
          return !tombstones.some(t => t.kind === 'preference' && t.topic === i.value && srcTs <= t.revoked_at);
        });
        if (keep.length !== interests.length) {
          this.db.prepare('UPDATE family_member SET interests=?,updated_at=? WHERE account_id=?')
            .run(JSON.stringify(keep), Date.now(), this.owner);
          purged += interests.length - keep.length;
        }
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return purged;
  }

  private recordTombstone(kind:string, topic:string, valueText:string, revokedAt:number, reason:string) {
    this.db.prepare('INSERT INTO personal_fact_tombstone(id,account_id,kind,topic,value_text,revoked_at,reason) VALUES(?,?,?,?,?,?,?)')
      .run(randomUUID(), this.owner, kind, topic, valueText, revokedAt, reason);
  }

  private remove(target:Target, cut=Date.now(), reason:'forget'|'overwrite'='forget'):boolean {
    const catalog=this.recallVersions?.()??[];
    const versions=new Map<string,Set<string>>();
    const sourceIds=new Set<string>();
    // One voice message can establish several independent facts. Match its exact
    // fact version for model receipts; keep the message ID for transcript masking.
    const track=(id:string,match:(e:RecallVersion)=>boolean)=>{
      if (!id) return;
      sourceIds.add(id);
      const candidates=catalog.filter(e=>e.sourceId===id);
      if (candidates.length) {
        const selected=versions.get(id)??new Set<string>();
        for (const e of candidates) if (match(e)) selected.add(e.version);
        versions.set(id,selected);
      }
    };
    if (target.factId) {
      const byMeta = this.db.prepare(`SELECT f.kind,f.topic,f.value,f.source_msg_id
        FROM personal_memory_fact f LEFT JOIN personal_memory_fact_meta m
        ON m.account_id=f.account_id AND m.kind=f.kind AND m.topic=f.topic
        WHERE f.account_id=? AND (m.fact_id=? OR (m.fact_id IS NULL AND f.topic=?))`).get(this.owner, target.factId, target.topic) as
        {kind:Fact['kind']; topic:string; value:string; source_msg_id:string}|undefined;
      if (byMeta) {
        target = {kind: byMeta.kind, topic: byMeta.topic};
      }
    }
    if (target.itemId) {
      const row=this.db.prepare('SELECT content,source_msg_id,type FROM memory_item WHERE id=? AND account_id=?').get(target.itemId,this.owner);
      if (!row) return false;
      this.db.prepare('DELETE FROM memory_item WHERE id=? AND account_id=?').run(target.itemId,this.owner);
      const content=String(row.content);
      this.recordTombstone(String(row.type), content, content, cut, reason);
      track(String(row.source_msg_id??''),e=>e.rawId===target.itemId);
      this.maskHistory(sourceIds,text=>content.length>1 && text.includes(content),versions);
      if (row.type==='preference' && row.source_msg_id) {
        const profile=this.db.prepare('SELECT interests FROM family_member WHERE account_id=?').get(this.owner);
        const interests=JSON.parse(String(profile?.interests??'[]')) as Interest[];
        const keep=interests.filter(i=>i.source_msg_id!==row.source_msg_id || ![i.value,'喜欢'+i.value,'喜欢吃'+i.value].includes(content));
        if (keep.length!==interests.length) this.db.prepare('UPDATE family_member SET interests=?,updated_at=? WHERE account_id=?')
          .run(JSON.stringify(keep),Date.now(),this.owner);
      }
      if (content.length>1) this.db.prepare("UPDATE relation_state SET self_narrative='' WHERE account_id=? AND instr(self_narrative,?)").run(this.owner,content);
      return true;
    }
    const {topic,kind}=target;
    const p=this.db.prepare(`SELECT nickname,preferred_address,interests,recent_emotion,personality_notes,
      birthday,gender,age_years FROM family_member WHERE account_id=?`).get(this.owner) as unknown as Profile;
    const known=this.db.prepare('SELECT kind,topic,value,source_msg_id FROM personal_memory_fact WHERE account_id=?').all(this.owner) as
      {kind:Fact['kind'];topic:string;value:string;source_msg_id:string}[];
    const canonicalText=new Set<string>();
    const terms=new Set<string>([topic]);
    const shortValues=new Set<string>();
    // A one-character name, gender or value may occur in many unrelated memories.
    // Remove its canonical source, never use it as a free substring across other records.
    const addValue=(s:string)=>{ if (s.length>1) terms.add(s); else if (s) shortValues.add(s); };
    let changed=false;
    for (const row of known) {
      if ((kind && row.kind!==kind) || !(row.topic===topic || (!kind && (row.value===topic || (topic.length>1 && row.value.includes(topic)))) || (kind==='name' && row.kind==='name'))) continue;
      this.db.prepare('DELETE FROM personal_memory_fact WHERE account_id=? AND kind=? AND topic=?').run(this.owner,row.kind,row.topic);
      this.db.prepare('DELETE FROM personal_memory_fact_meta WHERE account_id=? AND kind=? AND topic=?').run(this.owner,row.kind,row.topic);
      this.recordTombstone(row.kind, row.topic, row.value, cut, reason);
      track(row.source_msg_id,e=>e.kind===row.kind && e.topic===row.topic);
      canonicalText.add(factText({...row,quote:''}));
      if (row.kind!=='preference') addValue(row.value);
      changed=true;
    }
    const fields=new Map<string,string|null>();
    if (kind==='name' || (!kind && (p.nickname===topic || p.preferred_address===topic))) {
      addValue(p.nickname);
      addValue(p.preferred_address);
      fields.set('nickname',''); fields.set('preferred_address',''); changed ||= !!(p.nickname||p.preferred_address);
      if (p.nickname || p.preferred_address) this.recordTombstone('name', '称呼', p.nickname || p.preferred_address, cut, reason);
    }
    if (topic.length===1) { terms.delete(topic); shortValues.add(topic); }
    const mentions=(text:string|null) => !!text && ([...terms].some(t=>t && text.includes(t)) ||
      [...shortValues].some(t=>text===t || text==='喜欢'+t || text==='不喜欢'+t ||
        text==='不吃'+t || text==='叫我'+t || text==='昵称是'+t || text==='称呼你为'+t));
    if (!kind || kind==='fact') {
      if (/^(?:生日|出生年月|出生日期|年龄)$/u.test(topic) || (p.birthday && p.birthday===topic)) {
        if (p.birthday) terms.add(p.birthday);
        terms.add('生日'); terms.add('出生日期'); terms.add('出生年月');
        changed ||= !!p.birthday || p.age_years!==null;
        fields.set('birthday','');fields.set('age_years',null);fields.set('age_observed_at',null);
      }
      if ((topic==='性别'||topic===p.gender) && p.gender) {fields.set('gender',''); changed=true;}
    }
    for (const f of ['personality_notes','recent_emotion'] as const) if (p[f] && mentions(p[f])) {
      fields.set(f,''); changed=true;
    }
    const interests=JSON.parse(p.interests) as Interest[];
    const keep=interests.filter(i=>kind==='fact' || (kind==='preference' ? i.value!==topic : !mentions(i.value)));
    if (keep.length!==interests.length) {
      for (const item of interests) if (!keep.includes(item)) {
        if (typeof item.source_msg_id==='string') track(item.source_msg_id,e=>e.kind==='preference' && e.topic===item.value);
        this.recordTombstone('preference', item.value, '喜欢', cut, reason);
      }
      fields.set('interests',JSON.stringify(keep)); changed=true;
    }
    for (const [f,v] of fields)
      this.db.prepare('UPDATE family_member SET '+f+'=?,updated_at=? WHERE account_id=?').run(v,Date.now(),this.owner);
    const memory=this.db.prepare('SELECT id,content,subject,type,source_msg_id FROM memory_item WHERE account_id=?').all(this.owner) as {id:string;content:string;subject:string;type:string;source_msg_id:string}[];
    for (const m of memory) {
      if (kind==='preference') {
        const value=m.content.replace(/^(?:最)?(?:不喜欢吃|喜欢吃|不喜欢|喜欢|不爱吃|不吃|爱吃|讨厌|忌口)/u,'');
        if (value!==topic || (value===m.content && m.type!=='preference')) continue;
      } else if (kind==='fact') {
        if (!canonicalText.has(m.content) && m.content!==topic && !m.content.startsWith(topic+'是')) continue;
      } else if (!mentions(m.content) && !mentions(m.subject)) continue;
      if (m.source_msg_id) track(m.source_msg_id,e=>e.rawId===m.id);
      this.db.prepare('DELETE FROM memory_item WHERE id=? AND account_id=?').run(m.id,this.owner); changed=true;
    }
    // These two prompt sections can quote the old fact even after the corresponding memory was revoked.
    for (const t of terms) {
      const shots=this.db.prepare('DELETE FROM style_pool WHERE account_id=? AND (instr(child_said,?) OR instr(xiaoke_did,?))').run(this.owner,t,t);
      const narrative=this.db.prepare("UPDATE relation_state SET self_narrative='' WHERE account_id=? AND instr(self_narrative,?)").run(this.owner,t);
      if (shots.changes || narrative.changes) changed=true;
    }
    if (changed) {
      const phrases=[...canonicalText,...[...shortValues].flatMap(value=>['喜欢','不吃','叫我','称呼你为'].map(prefix=>prefix+value))];
      this.maskHistory(sourceIds,text=>mentions(text) || text.split(/[，,。？?！!、]/u).some(part=>phrases.some(phrase=>part.endsWith(phrase))),versions);
    }
    return changed;
  }

  apply(command:MemoryCommand,room:string,userText:string,reviewItemId?:string,options?:ApplyOptions):string {
    return this.applyWithReceipt(command,room,userText,reviewItemId,null,options).text;
  }

  applyWithReceipt(command:MemoryCommand,room:string,userText:string,reviewItemId?:string,voiceTurn:number|null=null,options?:ApplyOptions) {
    if (command.op==='clarify') return {text:command.text,replyId:null,factIds:[] as string[],idempotentReplay:false};
    if (command.op==='update_fuzzy') {
      const resolved = this.resolveCommand(room, userText, options?.now);
      if (!resolved || resolved.op==='clarify' || resolved.op==='update_fuzzy') {
        return {text:resolved?.op==='clarify'?resolved.text:'请说明具体要改哪一条记录。',replyId:null,factIds:[] as string[],idempotentReplay:false};
      }
      command = resolved;
    }
    const requestId = options?.requestId?.trim() || undefined;
    const id=randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (requestId) {
        const prior = this.db.prepare('SELECT reply_id,reply_text,fact_ids_json FROM personal_memory_idempotency WHERE account_id=? AND request_id=?')
          .get(this.owner, requestId) as {reply_id:string; reply_text:string; fact_ids_json:string}|undefined;
        if (prior) {
          this.db.exec('COMMIT');
          return {
            text: prior.reply_text,
            replyId: prior.reply_id,
            factIds: JSON.parse(prior.fact_ids_json) as string[],
            idempotentReplay: true,
          };
        }
      }
      const now = options?.now ?? Date.now();
      const cut=Math.max(now,this.revision+1);
      let answer:string;
      const factIds:string[]=[];
      if (reviewItemId) {
        const retired=this.db.prepare("UPDATE memory_item SET status='retracted' WHERE id=? AND account_id=? AND status='active'")
          .run(reviewItemId,this.owner);
        if (!retired.changes) throw new Error('review_item_changed');
      }
      if (command.op==='forget') {
        answer=this.remove(command.target, cut, 'forget')?'已经从长期记忆中移除了。':'没有找到这项已保存的记忆。';
      } else if (command.op==='scope_set') {
        const candidates = this.activeFacts(now).filter(f =>
          (!command.kind || f.kind===command.kind) && (f.topic===command.topic || f.topic.includes(command.topic) || command.topic.includes(f.topic)),
        );
        if (!candidates.length) {
          this.db.exec('COMMIT');
          return {text:`没有找到关于“${command.topic}”的已保存记忆。`,replyId:null,factIds:[],idempotentReplay:false};
        }
        const target = candidates[0];
        this.db.prepare(`INSERT INTO personal_memory_fact_meta(account_id,kind,topic,fact_id,speaker,subject,scope_label,valid_from,valid_until,end_condition,scope_status)
          VALUES(?,?,?,?,'user','owner',?,?,?,?,?)
          ON CONFLICT(account_id,kind,topic) DO UPDATE SET
            scope_label=excluded.scope_label,valid_from=excluded.valid_from,valid_until=excluded.valid_until,
            end_condition=excluded.end_condition,scope_status='active'`)
          .run(this.owner,target.kind,target.topic,target.id,command.scope.scopeLabel??'',command.scope.validFrom??cut,command.scope.validUntil??null,command.scope.endCondition??'','active');
        factIds.push(target.id);
        answer=`已经把“${target.topic}”的有效范围设为${command.scope.scopeLabel}。`;
      } else if (command.op==='expire_condition') {
        const rows = this.db.prepare(`SELECT f.kind,f.topic,f.value,m.fact_id,m.scope_label,m.end_condition
          FROM personal_memory_fact f JOIN personal_memory_fact_meta m
          ON m.account_id=f.account_id AND m.kind=f.kind AND m.topic=f.topic
          WHERE f.account_id=? AND m.scope_status='active' AND (instr(m.scope_label,?)>0 OR instr(m.end_condition,?)>0)`)
          .all(this.owner, command.condition, command.condition) as {kind:string; topic:string; value:string; fact_id:string; scope_label:string; end_condition:string}[];
        for (const r of rows) {
          this.db.prepare("UPDATE personal_memory_fact_meta SET scope_status='expired', valid_until=? WHERE account_id=? AND kind=? AND topic=?")
            .run(cut, this.owner, r.kind, r.topic);
          factIds.push(r.fact_id);
        }
        answer = rows.length
          ? `好的，${command.condition}期间的${rows.length}条临时偏好已到期停用，其他长期偏好保持不变。`
          : `目前没有生效中的${command.condition}期间临时偏好。`;
      } else {
        for (const f of command.facts) {
          const existingMeta = this.db.prepare('SELECT fact_id FROM personal_memory_fact_meta WHERE account_id=? AND kind=? AND topic=?')
            .get(this.owner, f.kind, f.topic) as {fact_id:string}|undefined;
          const preserveFactId = command.targetFactId ?? existingMeta?.fact_id ?? randomUUID();
          this.remove({kind:f.kind,topic:f.topic,factId:command.targetFactId}, cut, 'overwrite');
          // Clear matching tombstone when the owner intentionally writes a new value.
          this.db.prepare('DELETE FROM personal_fact_tombstone WHERE account_id=? AND kind=? AND topic=?')
            .run(this.owner, f.kind, f.topic);
          this.db.prepare('INSERT INTO personal_memory_fact(account_id,kind,topic,value,source_quote,source_msg_id,updated_at) VALUES(?,?,?,?,?,?,?)')
            .run(this.owner,f.kind,f.topic,f.value,f.quote,id,cut);
          this.db.prepare(`INSERT INTO personal_memory_fact_meta(account_id,kind,topic,fact_id,speaker,subject,scope_label,valid_from,valid_until,end_condition,scope_status)
            VALUES(?,?,?,?,?,?,?,?,?,?,'active')
            ON CONFLICT(account_id,kind,topic) DO UPDATE SET
              fact_id=excluded.fact_id,speaker=excluded.speaker,subject=excluded.subject,
              scope_label=excluded.scope_label,valid_from=excluded.valid_from,valid_until=excluded.valid_until,
              end_condition=excluded.end_condition,scope_status='active'`)
            .run(
              this.owner, f.kind, f.topic, preserveFactId,
              f.speaker ?? 'user',
              f.subject ?? 'owner',
              f.scope?.scopeLabel ?? '',
              f.scope?.validFrom ?? cut,
              f.scope?.validUntil ?? null,
              f.scope?.endCondition ?? '',
            );
          factIds.push(preserveFactId);
          if (f.kind==='name') {
            this.db.prepare('UPDATE family_member SET nickname=?, preferred_address=?,updated_at=? WHERE account_id=?').run(f.value,f.value,cut,this.owner);
          } else {
            this.db.prepare(`INSERT INTO memory_item(id,account_id,type,content,subject,source,session_id,source_role,source_quote,
              created_at,source_msg_id,valid_from) VALUES(?,?,?,?,?,'personal-owner',?,'user',?,?,?,?)`)
              .run(randomUUID(),this.owner,f.kind==='preference'?'preference':'event',factText(f),f.subject??'owner',room,f.quote,cut,id,cut);
            if(f.kind==='preference' && f.value==='喜欢' && !f.scope?.scopeLabel) {
              const profile=this.db.prepare('SELECT interests FROM family_member WHERE account_id=?').get(this.owner)!;
              const interests=JSON.parse(String(profile.interests)) as Interest[];
              interests.push({value:f.topic,confidence:1,last_updated:cut,source:'voice',state:'verified',evidence:f.quote,source_msg_id:id});
              this.db.prepare('UPDATE family_member SET interests=?,updated_at=? WHERE account_id=?').run(JSON.stringify(interests),cut,this.owner);
            }
          }
        }
        answer='记住了，'+command.facts.map(factText).join('，')+'。';
      }
      this.db.prepare(`INSERT INTO personal_memory_boundary(account_id,cut) VALUES(?,?)
        ON CONFLICT(account_id) DO UPDATE SET cut=excluded.cut`).run(this.owner,cut);
      const add=this.db.prepare(`INSERT INTO dialogs.conversation(id,account_id,session_id,role,text,ts,tokens,memory_excluded)
        VALUES(?,?,?,?,?,?,0,1)`);
      add.run(id,this.owner,room,'user',userText,cut);
      const replyId=randomUUID();
      add.run(replyId,this.owner,room,'assistant',answer,cut);
      this.recordRecall(replyId);
      const hide=this.db.prepare('INSERT OR IGNORE INTO personal_history_mask VALUES(?,?)');
      hide.run(this.owner,id);hide.run(this.owner,replyId);
      this.recordTrace(room,id,replyId,'memory_action',voiceTurn,null);
      if (command.op==='forget') {
        const retired=this.db.prepare('INSERT OR IGNORE INTO personal_whitebox_retired VALUES(?,?)');
        retired.run(this.owner,id);retired.run(this.owner,replyId);
      }
      if (requestId) {
        this.db.prepare('INSERT INTO personal_memory_idempotency(account_id,request_id,reply_id,reply_text,fact_ids_json,created_at) VALUES(?,?,?,?,?,?)')
          .run(this.owner, requestId, replyId, answer, JSON.stringify(factIds), cut);
      }
      this.db.exec('COMMIT');
      this.pendingDisambiguation.delete(room);
      return {text:answer,replyId,factIds,idempotentReplay:false};
    } catch (e) {
      this.db.exec('ROLLBACK');throw e;
    }
  }
}
