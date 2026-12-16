import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isCrisisContent } from './memory-safety-filter.js';
import { growthLedgerStore } from './growth-ledger-store.js';
import { alignSpokenToReferenceEndUtf16, conversationStore } from './conversation-store.js';
import { stripParenAsides } from './paren-filter.js';

// Phase 1 typed 情景记忆(docs/43 §8 定稿):promise/event/emotion/relation/preference。
// 与 family_member 同库(profile.db)不同表——profile.db 仍是孩子记忆的唯一物理真相源;
// 独立文件 = 独立域高内聚(团队评审后的 schema 全在这里,别散进 profile-store)。
// 并发安全同 profile-store 范式:DatabaseSync 全同步方法(无 await 间隙=原子),
// 双链路(WS pipeline / RTC custom-llm)回调在事件循环里串行执行,不会 lost update。

// concern：P0 人格成长 M5 foresight（方案 §M5）——「值得关心的事」（明天考试/换牙/和同学闹别扭），
// 带 due 复用 promise 的解析链；due 过后 7 天惰性归档（不像 promise 永不淘汰——关心过期就翻篇）。
export type MemoryType = 'promise' | 'event' | 'emotion' | 'relation' | 'preference' | 'concern';

export type MemoryItem = {
  id: string;
  account_id: string;
  type: MemoryType;
  content: string;
  subject: string; // promise:'xiaoke'|'child';relation:人名;其余 ''
  status: 'active' | 'resolved' | 'retracted' | 'archived';
  confidence: number;
  source: string; // voice | parent | system
  session_id: string; // 溯源(评审 C3)
  source_role: string; // user | assistant(评审 C1:promise by=xiaoke 必须来自 assistant)
  source_quote: string; // 证据原话片段(评审 C1,服务端校验后存档)
  due_text: string; // promise 原始时间表达(评审 X1:"明天"/"周五"/"下次")
  due_at: number | null; // 解析出的绝对时间;解析不了为 null
  due_granularity: string; // day | next_session | unknown | ''
  meta: string; // JSON 扩展(评审 C3)
  created_at: number;
  last_injected_at: number; // 注入回执,异步写(评审 X3:绝不在读路径同步写)
  resolved_at: number | null;
  // R2（2026-09-03）：证据链——指回 conversation.id；被谁取代；有效期（旧条不删，valid_to 关闭）
  source_msg_id: string;
  superseded_by: string;
  valid_from: number | null;
  valid_to: number | null;
};

export type NewMemoryItem = {
  type: MemoryType;
  content: string;
  subject?: string;
  confidence?: number;
  source?: string;
  session_id?: string;
  source_role?: string;
  source_quote?: string;
  due_text?: string;
  source_msg_id?: string; // R2：抽取自哪条 conversation（服务端按证据/本轮定位，非 LLM 给）
  meta?: Record<string, unknown>; // 扩展（promise.expect 等），入库 JSON
};

// 非 promise 类的存量上限(写时淘汰最旧;promise 永不淘汰——评审 X2:淘汰 active promise=系统性失约)。
const TYPE_CAP: Record<Exclude<MemoryType, 'promise'>, number> = {
  event: 30,
  emotion: 60,
  relation: 8,
  preference: 10,
  concern: 8,
};
const PROMISE_ACTIVE_WARN = 8; // active promise 超过则 log 警告(不淘汰,人工看)
const EMOTION_ARCHIVE_MS = 30 * 24 * 3600 * 1000; // emotion 30 天归档(评审 C4)
const CONCERN_ARCHIVE_AFTER_DUE_MS = 7 * 24 * 3600 * 1000; // concern due 过后 7 天归档(无 due 按 created_at)

const DEFAULT_DB_PATH = './data/profile.db';

function resolveDbPath(): string {
  const raw = process.env.PROFILE_DB_PATH?.trim() || DEFAULT_DB_PATH;
  return resolve(process.cwd(), raw);
}

/**
 * due_text 规则解析(评审 X1)。零 LLM:只认高频儿童口语时间词,认不出 → unknown(注入端按"下次见面"渲染)。
 * 返回 due_at=当天 23:59:59 本地时间(粒度到天足够——小可只需判断"今天该兑现/已过期")。
 */
export function parseDue(dueText: string, now = Date.now()): { due_at: number | null; due_granularity: string } {
  const t = (dueText || '').trim();
  if (!t) return { due_at: null, due_granularity: '' };
  const endOfDay = (offsetDays: number): number => {
    const d = new Date(now);
    d.setDate(d.getDate() + offsetDays);
    d.setHours(23, 59, 59, 0);
    return d.getTime();
  };
  if (/今天|今晚|一会|等下|待会/.test(t)) return { due_at: endOfDay(0), due_granularity: 'day' };
  if (/明天|明晚/.test(t)) return { due_at: endOfDay(1), due_granularity: 'day' };
  if (/后天/.test(t)) return { due_at: endOfDay(2), due_granularity: 'day' };
  const wk = /(?:周|星期|礼拜)([一二三四五六日天])/.exec(t);
  if (wk) {
    const map: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };
    const target = map[wk[1]];
    const cur = new Date(now).getDay();
    let diff = (target - cur + 7) % 7;
    if (diff === 0) diff = 7; // "周五说的周五" 指下一个周五
    return { due_at: endOfDay(diff), due_granularity: 'day' };
  }
  if (/下次|下回|以后|再见面|见面/.test(t)) return { due_at: null, due_granularity: 'next_session' };
  return { due_at: null, due_granularity: 'unknown' };
}

const PROMISE_STOP_CHARS = new Set([
  ...'小可我你他她它的了呢呀啊吧哦嘛给去来和跟再先多要会能好答应说约定一定保证可以没问题行个一',
]);

const NUM_LEFT_BOUND_GUARD_SRC = '(?<![0-9零〇一二两三四五六七八九十百千万半点.])';
const CLOCK_NUM_LEFT_BOUND_SRC = `(?:(?<=(?:周|星期|礼拜)[一二三四五六]|五一)|${NUM_LEFT_BOUND_GUARD_SRC})`;
const SCORE_CONTEXT_GUARD_SRC =
  '(?<!(?:[考得拿扣加减差满总积比评打赢输超涨降达][了过到完掉出够满上好]{0,2}|突破|超过|达到|考取|拿到|得到|获得|取得|扣掉|加上|减去|相差|只差|还差|成绩|分数|得分|满分|总分|平均分|及格分)(?:了|过)?(?:一?个|个|到|上|满|足|够|有|是)?)';
const DECIMAL_POINT_NUM_SRC =
  '(?:[0-9]+\\.[0-9]+|[0-9零〇一二两三四五六七八九十百千万]+点[0-9零〇一二两三四五六七八九]+(?=(?:个?(?:小时|钟头|星期|礼拜|月)|天|日|周|年|刻钟|分钟|秒钟?)))';
const APPROX_LAI_NUM_SRC = '[0-9零〇一二两三四五六七八九十百千万]+来';
const APPROX_BA_NUM_SRC = '[百千万]把';
const NUM_TOKEN_SRC =
  `(?:${DECIMAL_POINT_NUM_SRC}|${APPROX_LAI_NUM_SRC}|${APPROX_BA_NUM_SRC}|[0-9]+|[零〇一二两三四五六七八九十百千万几多]+)`;
const EXACT_NUM_TOKEN_SRC =
  `(?:${DECIMAL_POINT_NUM_SRC}|[0-9]+|[零〇一二两三四五六七八九十百千万]+)`;
const CLOCK_HOUR_SRC = '(?:2[0-4]|[01]?[0-9]|两|二十[一二三四]?|十[一二三四五六七八九]?|[零〇一二三四五六七八九])';
const CLOCK_MINUTE_TAIL_SRC =
  '(?:半|[一三]刻|[零〇]?(?:[0-5]?[0-9]|[一二三四五]?十[一二三四五六七八九]?|[零〇一二三四五六七八九])分(?:钟)?|[零〇][0-9一二三四五六七八九]|(?:[1-5][0-9]|[一二三四五]十[一二三四五六七八九]?)(?![0-9零〇一二三四五六七八九十百千万]|个?(?:小时|钟头|星期|礼拜|月)|天|日|周|年|刻|秒))';
const VALID_BARE_YIDIAN_LEFT_SRC =
  '(?:^|[，,。！？!?；;：:、\\s（(【\\[“"‘\']|今天|今日|今早|今晨|今晚|今夜|明天|明日|明早|明晨|明晚|明夜|后天|大后天|昨天|昨日|昨早|昨晚|前天|周末|(?:周|星期|礼拜)[一二三四五六日天]|[0-9零〇一二三四五六七八九十]+(?:号|日)|早上|早晨|清晨|凌晨|上午|中午|正午|下午|午后|晚上|夜晚|夜里|傍晚|深夜|半夜|答应你|答应|保证|向你保证|承诺|约定|约好|说好|等到|到了|改到|推迟到|提前到|定在|约在|(?<!自)在|从|(?<![\\u4e00-\\u9fa5])到|(?<=[，,。！？!?；;：:\\s]|答应你|答应|我们|咱们|我)到|小可|咱们|我们|我|你|他|她)';
const DEGREE_YIDIAN_BLOCK_SRC =
  `(?!(?<!${VALID_BARE_YIDIAN_LEFT_SRC})(?:一|1)点(?!钟|半|[一三]刻|[零〇0-5一二三四五]))`;
const CLOCK_TIME_TOKEN_SRC =
  `${CLOCK_NUM_LEFT_BOUND_SRC}${DEGREE_YIDIAN_BLOCK_SRC}(?:${CLOCK_HOUR_SRC}点(?:钟|${CLOCK_MINUTE_TAIL_SRC})|${CLOCK_HOUR_SRC}点(?![点儿也都不没零〇一二三四五六七八九0-9]|个?(?:小时|钟头))|${CLOCK_HOUR_SRC}(?<!小)时(?:${CLOCK_MINUTE_TAIL_SRC})?)(?:以后|之后|后|以前|之前|前|整|正)?`;
const REL_SINGLE_UNIT_SRC =
  `(?:个把(?:天|日|周|星期|礼拜|月|小时|钟头|分钟?|年)|${NUM_LEFT_BOUND_GUARD_SRC}${APPROX_BA_NUM_SRC}(?:天|日|周|个?星期|个?礼拜|个?月|年|个?小时|个?钟头|刻钟|分钟?|秒钟?)|${NUM_LEFT_BOUND_GUARD_SRC}${NUM_TOKEN_SRC}个(?:半|多)(?:星期|礼拜|月|小时|钟头)|${NUM_LEFT_BOUND_GUARD_SRC}${EXACT_NUM_TOKEN_SRC}分半钟?|半个?(?:天|日|周|星期|礼拜|月|年|小时|钟头)|${NUM_LEFT_BOUND_GUARD_SRC}(?<![0-9零〇一二两三四五六七八九十]点[零〇]?)${EXACT_NUM_TOKEN_SRC}分(?=[零〇]?${NUM_TOKEN_SRC}秒|半)|(?<=(?:小时|钟头)(?:[零〇]|又)?)${EXACT_NUM_TOKEN_SRC}分(?!钟)|${NUM_LEFT_BOUND_GUARD_SRC}${SCORE_CONTEXT_GUARD_SRC}(?<![0-9零〇一二两三四五六七八九十]点[零〇]?)${NUM_TOKEN_SRC}分(?!钟)(?:多)?|${NUM_LEFT_BOUND_GUARD_SRC}(?<![0-9零〇一二两三四五六七八九十]点[零〇]?)${NUM_TOKEN_SRC}(?:天|日|周|个?星期|个?礼拜|个?月|年|个?小时|个?钟头|刻钟|分钟|秒钟?)(?:半|多)?)`;
const REL_OFFSET_QTY_UNIT_SRC = `${REL_SINGLE_UNIT_SRC}(?:(?:[零〇]|又)?${REL_SINGLE_UNIT_SRC}){0,2}`;
export const REL_OFFSET_TOKEN_SRC =
  `(?:(?:再过|过)(?:${REL_OFFSET_QTY_UNIT_SRC}|[0-9零〇一二两三四五六七八九十百千万几多]+(?:一?阵子|段时间))|前(?:${REL_OFFSET_QTY_UNIT_SRC}|[0-9零〇一二两三四五六七八九十百千万几多]+(?:一?阵子|段时间))|${REL_OFFSET_QTY_UNIT_SRC}(?:以后|之后|后|以前|之前|前))`;

const PROMISE_TIME_RE = new RegExp(
  `大后天|今天|今日|今早|今晨|今晚|今夜|明天|明日|明早|明晨|明晚|明夜|后天|昨天|昨日|昨早|昨晚|昨夜|前天|(?:下个?|这|这个|本|上个?)?周末|(?:下个?|这|这个|本|上个?)(?:周|星期|礼拜)[一二三四五六日天]|(?:周|星期|礼拜)[一二三四五六日天]|(?:下个?|这个?|本|上个?)(?:周|星期|礼拜)|(?:下个?|这个?|本|上个?)月|明年|今年|去年|后年|前年|寒假|暑假|春节|过年|国庆|元旦|五一|早上|早晨|清晨|上午|中午|下午|晚上|夜里|夜晚|傍晚|放学后|下课后|起床后|睡前|睡觉前|${CLOCK_TIME_TOKEN_SRC}|${REL_OFFSET_TOKEN_SRC}|过一?阵子|过段时间|前一?阵子|前段时间|下次|下回|上次|上回|以后|将来|日后|回头|改天|以前|之前|刚才|刚刚|现在|此刻`,
  'g',
);
const PROMISE_VERBS = [...'讲教玩唱猜看聊背画做带陪学听查搜写演读'];
export const ACTION_VERBS = [
  ...'讲教玩唱猜看聊背画做带陪学听查搜写演读抄朗诵阅默吟描观逛买吃喝睡行走跑跳游滑骑飞洗刷穿戴拆修种养摘抓拍踢弹吹折拼搭叠剪贴涂捏爬登坐乘送借换练考赛帮救找藏捉喂遛抱哄哭喊扫擦拖拾享打等接拿取领交卖寄搬摆放挂划钓赏捞荡晒捡堆挖浇碰',
];
const ACTION_VERB_SET = new Set(ACTION_VERBS);

const LOCALIZER_ONLY_NP_SRC =
  '(?:上面|下面|里面|外面|前面|后面|旁边|底下|边上|上头|下头|里头|外头|前头|后头|中间|中央|附近|那儿|这儿|那里|这里|[上下里外前后内中底旁处儿])';
const VERBAL_HUA_REL_OBJ_GUARD_SRC =
  `(?!(?:放|摆|挂|贴|装|塞|夹|收|拿|带|送|交|寄|搬|站|躺|坐|靠|停|落)[^，,。.！!？?；;画的]{0,10}的(?!(?:${LOCALIZER_ONLY_NP_SRC})(?:[，,。.！!？?；;\\s]|$))[\\u4e00-\\u9fa5]{1,8}(?<!上面|下面|里面|外面|前面|后面|旁边|底下|边上|上头|下头|里头|外头|前头|后头|中间|中央|附近|[上下里外前后内中底旁处])(?=[，,。.！!？?；;\\s]|$))`;
const TOPIC_HUA_DISPOSAL_INFIX_QTY_SRC =
  '(?:(?:一?下|[0-9一二两三四五六七八九十]+(?:个|次|遍|下|张)|个|张|好)?(?:[\\u4e00-\\u9fa5]{1,6}的)?)';
const TOPIC_HUA_DISPOSAL_VP_SRC =
  `(?:(?:交|送|寄|发|还|捐|卖|退|收|挂|贴|摆|放|装|存|留|拿|带|搬|运|领|取|写|签|署|标|注|盖|印)(?:给|到|在|往|向|上|下|进|出|回|起|开|满|好|走|齐|完|妥|稳|平|正|直|由|去|来|着|了)|(?:写|签|署|标|注|填)(?:了|过|上|好)?${TOPIC_HUA_DISPOSAL_INFIX_QTY_SRC}(?:名字|姓名|班级|学号|日期|标题|落款)|(?:签|署)(?:了|过|上|好|完)?${TOPIC_HUA_DISPOSAL_INFIX_QTY_SRC}(?:名(?:字)?|字)|落(?:了|过|上|好|完)?${TOPIC_HUA_DISPOSAL_INFIX_QTY_SRC}款|盖(?:了|过|上|好|完)?${TOPIC_HUA_DISPOSAL_INFIX_QTY_SRC}(?:章|印|戳)|贴(?:了|过|上|好)?${TOPIC_HUA_DISPOSAL_INFIX_QTY_SRC}标签|题(?:了|过|上|好)?${TOPIC_HUA_DISPOSAL_INFIX_QTY_SRC}(?:字|词|款|跋)|(?:放|摆|挂|贴|装|塞|夹|收)[^\\s，,。.！!？?；;画]{1,8}${LOCALIZER_ONLY_NP_SRC}(?!的[\\u4e00-\\u9fa5])|展示|展出|展览|参展|参赛|评比|评分|打分|批改|检查|验收|归档|存档|保存|收藏|上交|提交|装裱|装框|塑封|过塑|拍卖|出售|收齐|收走|收回|晾干|晒干|吹干|弄脏|弄湿|弄丢|弄坏)`;
const TOPIC_HUA_AGENT_SUBJECT_SRC =
  '(?:[\\u4e00-\\u9fa5]{1,3}老师|老师|班主任|校长|园长|班长|课代表|委员|组长|评委|妈妈|爸爸|爷爷|奶奶|外公|外婆|姥姥|姥爷|叔叔|阿姨|哥哥|姐姐|弟弟|妹妹|同学|朋友|家长|自己|本人|作者|我|你|他|她|我们|咱们|大家)(?:们)?';
const TOPIC_HUA_AGENT_DISPOSAL_SRC =
  `(?:(?:[请让叫派托给由被]|麻烦|拜托)[^\\s，,。.！!？?；;画]{1,16}(?:收|交|拿|带|挂|贴|摆|放|看|评|批|改|选|展|存|留|领|取|寄|送|发|捐|卖|退|检|查|签|署|盖|落|题|裱|装)|${TOPIC_HUA_AGENT_SUBJECT_SRC}(?:(?:会|要|来|负责|统一|全部|先|再|帮[\\u4e00-\\u9fa5]{0,2})+|在[^\\s，,。.！!？?；;画]{1,12})(?:收|交|拿|带|检查|批改|评分|打分|评比|展示|展出|装裱|归档|保存|${TOPIC_HUA_DISPOSAL_VP_SRC}))`;
const TOPIC_HUA_LEFT_GUARD_SRC = '(?<![去来要会能想先再多快慢别不没在正教学练继续开始准备打算画])';

const PURE_NOUN_COMPOUND_RE = new RegExp(
  `(?<=[把将被连](?:(?:[0-9一二两三四五六七八九十百千万半几这那哪每某多好些许多不少所有全部]+(?:幅|张|副|帧|卷|轴|册|本|套|批|组|件|份|些)?)|(?:[^，,。.！!？?；;把将被连画\\s]{1,8}的))(?:新|旧)?|[把将被连](?:新|旧)?)画(?!画)|(?<![没不])(?<=有(?:[0-9一二两三四五六七八九十百千万半几多好些许多不少新旧名古]+(?:幅|张|副|帧|卷|轴|册|本|套|批|组|件|份)?)?)画(?!画)|(?:(?:我|你|他|她|它|咱们|我们|你们|他们|她们|它们|自己|别人|大家|妈妈|爸爸|爷爷|奶奶|外公|外婆|姥姥|姥爷|哥哥|姐姐|弟弟|妹妹|叔叔|阿姨|老师|同学|朋友|孩子|小朋友|画家|大师)(?:们)?的)画(?!画)|${TOPIC_HUA_LEFT_GUARD_SRC}画(?!画)${VERBAL_HUA_REL_OBJ_GUARD_SRC}(?=[，,]?\\s*(?:${TOPIC_HUA_DISPOSAL_VP_SRC}|${TOPIC_HUA_AGENT_DISPOSAL_SRC}|[^，,。.！!？?；;去来画]{0,22}?(?:展出|展览|参展|装裱|装框|塑封|过塑|拍卖|获奖|得奖|拿奖|评奖|评比|评分|打分|批改|入围|入选|上交|提交|收齐|收走|收回|晾干|晒干|吹干|挂在墙上|贴在墙上|裱起来|框起来|褪色|发黄|被(?![子单套褥壳])|由[\\u4e00-\\u9fa5]{1,6}(?:收|挂|贴|摆|放|展|评|选|带|拿|保|装|交))))|${TOPIC_HUA_LEFT_GUARD_SRC}画(?!画)${VERBAL_HUA_REL_OBJ_GUARD_SRC}(?=[，,]?\\s*(?:[按分由从向往给对跟和与同连照据凭依把将被请让叫派托]|(?<![把将][^，,。.！!？?；;]{1,8})在|${TOPIC_HUA_AGENT_SUBJECT_SRC}|(?:左上|左下|右上|右下|正中|空白|留白)(?:角|处|边|部|方)?|正面|反面|背面|后面|前面|上面|下面|里面|外面|底下|旁边|边上|边缘|四周|中间|中央|角落|底端|顶端|开头|结尾|封底|封面|画背|画框|麻烦|劳驾|烦请|拜托|记得|记住|别忘(?:了)?|勿忘|莫忘|切记|千万|注意|小心|当心|留心|抓紧|赶紧|赶快|趁早|尽早|不必|不用|无需|无须|不要|不能|不可|别|一定|必定|肯定|决定|注定|需(?:要)?|应该|应当|理应|必须|务必|可以|可能|也许|大概|恐怕|只好|只能|只得|还得|还要|还是|最好|尽量|准备|打算|计划|终于|果然|居然|竟然|已经|早已|业已|尚未|还未|还没|正在|即将|将要|马上|立刻|刚刚|统一|首次|初次|再次|重新|集中|分批|分组|分班|轮流|依次|逐一|按时|准时|及时|提前|尽快|全部|全都|悉数|尽数|全数|统统|所有|一[并同齐起块道律概]|各自|分别|陆续|先后|同时|正式|公开|免费|顺利|成功|单独|直接|亲自|顺便|专门|特意|先|再|都(?!市)|也|还|又|就|才|只|全|总|皆|均|更|最|很|真|太|超|挺|会(?![议场长员徽馆所堂])|要(?!塞)|能|可|得|将|未|没|不(?!了|成|动|完|好|上|出|起|住|下|掉|开|着|得))[^，,。.！!？?；;画]{0,24}?${TOPIC_HUA_DISPOSAL_VP_SRC})|(?<=(?:和|跟|与|以及|还有|及|、)(?:这|那|哪|每|某|几|多|我|你|他|她|我们|他们)?(?:幅|张|些|的)?)画(?!画)(?=[^，,。.！!？?；;画]{0,20}?(?:${TOPIC_HUA_DISPOSAL_VP_SRC}|一[并同齐起块道律概]|统一|首次|全部|悉数|尽数|全数|全都|统统|皆|均|都|也|已经|早已|业已|尚未|还未|正在|即将|正式|公开|免费|顺利|成功|入选|得奖|获奖))|(?<=[\\u4e00-\\u9fa5]的)画(?!画)(?=[，,。.！!？?、；;：:\\s]|$|(?:一[并同齐起块道律概]|一块儿|统一|首次|全部|悉数|尽数|全数|全都|统统|各自|分别|皆|均|早已|业已|尚未|还未|即将|正式|公开|免费|顺利|成功|请|麻烦|记得|记住|别忘|千万|注意|一定|必定|肯定|需(?:要)?|应该|应当|必须|会(?![议场长员徽馆所堂])|要(?!塞)|能|可以|可能|将|已经|已|正|正在|刚|刚刚|都(?!市)|也|还|又|就|才|被(?![子单套褥壳])|由|给|在|往|向|和|跟|与|以及|还有|及|、|送|挂|贴|摆|放|展|拿|带|收|藏|卖|买|换|借|捐|赠|交|取|领|寄|丢|掉|坏|破|湿|脏|干|得|获|真|很|太|超|最|挺|好|是|有|没|不(?!了|成|动|完|好|上|出|起|住|下|掉|开|着|得)))|(?<!画)画(?!画)${VERBAL_HUA_REL_OBJ_GUARD_SRC}(?=(?:一[并同齐起块道律概]|一块儿|统一|首次|初次|全部|悉数|尽数|全数|全都|统统|各自|分别|陆续|先后|同时|皆|均|早已|业已|尚未|还未|即将|正式|公开|免费|顺利|成功|请|麻烦|记得|记住|别忘|千万|不必|不用|一定|必定|肯定|需(?:要)?|应该|应当|必须|会(?![议场长员徽馆所堂])|要(?!塞)|能|可以|可能|将|将会|已经|已|正|正在|刚|刚刚|都(?!市)|也|还|又|就|才|只|全|被(?![子单套褥壳])|由|真|很|太|超|最|挺|特别|非常|是(?!非)|没(?:有)?(?:干|坏|破|丢|湿|脏)|不(?:会|是|在|见|好|错|行))|(?:(?:和|跟|与|以及|还有|及|、)(?:[^，,。.！!？?；;去来不没]{1,12}?)(?:一[并同齐起块道律概]|统一|首次|全部|悉数|尽数|全数|全都|统统|皆|均|都|也|全|被|请|记得|需|一定|会|要|能|已经|早已|正在|即将|正式|公开|在|展出|展览|展示|参展|参赛|评比|入选|得奖|获奖|装裱|挂|贴|摆|放|送|交|寄|带|拿|取|领|收|藏))|(?:(?<![把将][^，,。.！!？?；;]{1,8})在[^，,。.！!？?；;]{1,10}(?:展出|展览|展示|参展|挂着|贴着|摆着|放着|保存|收藏))|(?:(?:交|送|寄|发|还|捐|卖|退|收|挂|贴|摆|放|装|拿|带|搬)(?:给|到|在|往|向|上|下|进|出|回|起|好|走|齐|去|来)|展出|展览|展示|参展|参赛|评比|入选|得奖|获奖|装裱|拍卖|褪色|发黄|坏了|破了|湿了|脏了|干了|丢了|掉了))|(?:[0-9一二两三四五六七八九十百千万半几这那哪每某另上下头首末]+(?:幅|张|副|帧|卷|轴|册|本|套|批|组|件|份)(?:[^，,。.！!？?；;和或与及并只但去来不没画\\s]{0,10})?)画(?!画)|(?:这|那|哪|每|某|许多|不少|很多|好多|所有|全部)(?:些)?画(?!画)|(?<=[买卖看赏观挂送借收藏拿带换找挑选装裱撕剪贴抢赠捐展示展出展览欣赏喜欢讨厌取领交搬运寄发摆放存留](?:[^，,。.！!？?；;和或与及并只但去来要不没画]{0,10})?)画(?!画)|(?:漂亮|好看|美丽|可爱|精美|彩色|黑白|著名|心爱|新|旧)的?画(?!画)|(?:装饰|简笔|水粉|卡通|宣传|连环|工笔|写意|临摹|静物|素描|速写|彩绘|涂鸦|拼贴|刺绣|木刻|钢笔|毛笔|水彩|水墨|铅笔|蜡笔|彩铅|丙烯|儿童|风景|人物|山水|花鸟|动物|植物|抽象|现代|古典|传统|名|古|字|年|版|壁|油|国|漫|动|图|插|挂|沙|贴|树叶|手指|刮刮|钻石|立体|剪纸)画(?!画)|画(?:作|卷|集|框|廊|室|板|布|报|册|展|家|师|坛|风|派|品|稿|轴|屏|夹|筒|袋|笔|纸|片|面|儿)|(?:[0-9一二两三四五六七八九十百千万几这那哪各每某同别]+)种|品种|物种|花种|菜种|树种|种子|颐和园|圆明园|植物园|动物园|游乐园|游乐场|幼儿园|工业园|创业园|产业园|科技园|软件园|花园|校园|果园|菜园|茶园|庄园|家园|乐园|墓园|陵园|园区|走廊|走道|人行道|好看|难看|好听|难听|好玩|直接|等级|平等|相等|高等|中等|低等|放学|放假|放心|放弃|计划|企划|划算|收音机|放大镜|拉链|拖拉机|丝带|彩带|鞋带|腰带|皮带|胶带|磁带|热带|海带|发带|领带|后背|手背|脚背|椅背|靠背|球赛|决赛|半决赛|预赛|联赛|大赛|赛场|赛车|赛道|导演|主演|学校|同学|数学|科学|小学|中学|大学|学期|学费|学生|学霸|学问|学者|文学|化学|医学|游记|游戏|游客|导游|手游|桌游|网游|泳池|玩具|玩偶|玩笑|动画片|动画|漫画|图画|飞机|飞船|飞碟|机场|滑梯|滑板|轮滑鞋|溜冰鞋|跑车|跑道|跑步机|跳棋|睡衣|睡袋|背包|书包|球拍|拍子|节拍|贴纸|便利贴|冰箱贴|创可贴|剪刀|指甲剪|牙刷|刷子|画刷|考卷|试卷|考场|考点|考古|练习册|练习题|训练营|陪练|教室|教师|教材|教练|教程|讲座|讲台|演员|演技|演唱会|歌手|歌曲|歌词|歌谣|唱片|唱机|合唱团|观众|景观|素描|小吃|吹风机|洗手液|洗衣机|摄影展`,
  'g',
);

function buildPureNounMask(text: string): boolean[] {
  const chars = [...text];
  const mask = new Array<boolean>(chars.length).fill(false);
  const re = new RegExp(PURE_NOUN_COMPOUND_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const startCp = [...text.slice(0, m.index)].length;
    const lenCp = [...m[0]].length;
    for (let k = 0; k < lenCp && startCp + k < mask.length; k += 1) {
      mask[startCp + k] = true;
    }
  }
  return mask;
}

function cleanPunct(s: string): string {
  // 保留小数内部的小数点（如「1.5小时」不得被洗成「15小时」），仅清除非数字间句点与其他标点！
  return s
    .replace(/[\s，,。！!？?、；;：:“”"‘’'（）()【】\[\]—\-~～·]/g, '')
    .replace(/(?<![0-9])\.|\.(?![0-9])/g, '');
}

function extractSemanticChars(s: string, stopSet: Set<string>): string[] {
  return [...cleanPunct(s)].filter((ch) => !stopSet.has(ch));
}

export function collapseNominalHuaTopicCommas(raw: string): string {
  if (!raw || !raw.includes('画') || !/[，,]/.test(raw)) return raw;
  const mask = buildPureNounMask(raw);
  const chars = [...raw];
  let out = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    out += ch;
    if (ch === '画' && mask[i]) {
      let j = i + 1;
      let sawComma = false;
      while (j < chars.length && (chars[j] === '，' || chars[j] === ',' || chars[j] === ' ')) {
        if (chars[j] === '，' || chars[j] === ',') sawComma = true;
        j += 1;
      }
      if (sawComma) {
        i = j - 1;
      }
    }
  }
  return out;
}

function stripStageDirections16(raw: string): string {
  // 对齐 Rust textproc::strip_stage_directions (MAX_INNER = 16)：剥离闭合舞台指示（笑）、(点头)、【小声】、[开心]、*叹气*
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['（', '）'],
    ['(', ')'],
    ['【', '】'],
    ['[', ']'],
    ['*', '*'],
  ];
  const chars = [...raw];
  let out = '';
  let i = 0;
  while (i < chars.length) {
    const c = chars[i]!;
    const pair = pairs.find(([open]) => open === c);
    if (pair) {
      const close = pair[1];
      let off = -1;
      for (let k = 0; k <= 16 && i + 1 + k < chars.length; k += 1) {
        if (chars[i + 1 + k] === close) {
          off = k;
          break;
        }
      }
      if (off >= 0 && (c !== '*' || off > 0)) {
        i += off + 2;
        continue;
      }
    }
    out += c;
    i += 1;
  }
  return out;
}

function stripControlMarkers(raw: string): string {
  const withoutDev = stripParenAsides(
    raw
      .replace(/\[\[DEV:[^\]]*\]\]/gi, '')
      .replace(/\[EXIT\]/gi, ''),
  );
  return stripStageDirections16(withoutDev).trim();
}

function extractCoreObjectChars(content: string): string[] {
  const proj = stripEmbeddedComitativeRelClauses(content);
  const withoutTime = cleanPunct(proj.replace(PROMISE_TIME_RE, ''));
  const verbSet = new Set(PROMISE_VERBS);
  const nounMask = buildPureNounMask(withoutTime);
  return [...withoutTime].filter((ch, idx) => !PROMISE_STOP_CHARS.has(ch) && (nounMask[idx] || !verbSet.has(ch)));
}

function splitSentenceUnits(text: string): Array<{ text: string; rawText: string; closed: boolean }> {
  const units: Array<{ text: string; rawText: string; closed: boolean }> = [];
  const re = /([^。！？!?；;~～\n]+)([。！？!?；;~～\n]+[”"’'）)]*)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const body = (m[1] ?? '').trim();
    if (!body) continue;
    const punct = m[2] ?? '';
    units.push({ text: body, rawText: `${body}${punct}`, closed: Boolean(punct) });
  }
  return units;
}

function stripEdgeSentencePunct(s: string): string {
  return s.replace(/^[，,、。！？!?；;：:~～…—\s“"‘'（(]+|[，,、。！？!?；;：:~～…—\s”"’'）)]+$/g, '').trim();
}

function isInterrogativeSubClause(sc: string): boolean {
  return /[吗呢？?]$|(?:想听|想看|想玩|喜欢|要不要|好不好|行不行)/.test(sc);
}

const PURE_PROMISE_LEAD_RE =
  /^(?:好呀|好的呀|好的|好哒|好嘞|没问题|行呀|行|放心吧|包在我身上)?(?:我|小可)?(?:一定)?(?:答应|保证|向你保证|承诺|发誓)(?:你|小朋友|大家)?(?:哦|啦|呀|了|哈)?$|^(?:我们|咱们)?(?:拉钩|拉钩上吊|约好|约好了|约定|说好了|一言为定)(?:哦|啦|呀|了)?$/;
const PURE_TIME_LEAD_RE = new RegExp(
  `^(?:等|到了)?(?:(?:今天|今晚|今早|明天|明晚|明早|后天|大后天|昨天|前天|(?:下个?|这|这个|本|上个?)?周末|(?:下个?|这个?|本|上个?)(?:周|星期|礼拜)[一二三四五六日天]|(?:周|星期|礼拜)[一二三四五六日天]|(?:下个?|这个?|本|上个?)(?:周|星期|礼拜)|(?:下个?|这个?|本|上个?)月|明年|今年|去年|后年|前年|寒假|暑假|春节|过年|国庆|元旦|五一|${REL_OFFSET_TOKEN_SRC}|过一?阵子|过段时间|前一?阵子|前段时间|下次|下回|上次|上回|以后|将来|日后|回头|改天|早上|上午|中午|下午|晚上|夜里|放学后|放学|睡前|睡觉前|起床后|起床|吃完饭后|吃完饭|吃饭后|写完作业后|写完作业|做完作业后|做完作业|下课后|下课)(?:的时候|以后|之后|后|再)?)+(?:咱们|我们|我|小可)?(?:再)?$`,
);
const HARMLESS_FIXED_NEG_RE =
  /(?:好不好|行不行|可不可以|要不要|成不成|对不对)[呀啊哦啦呢吧嘛]*$|不见不散|没问题|没关系|没事|不客气|不用谢|不好意思|迫不及待|目不转睛|爱不释手|不知不觉|不慌不忙|不紧不慢|不约而同|不可思议|了不起|好久不见|怪不得|恨不得|舍不得|巴不得|不得了|差不多|说不定|不但|不仅|不妨/g;
const LEADING_CONJ_BUGUO_RE = /^不过(?![去来河桥关夜敏年节]|生日|马路)/;
const CLAUSE_NEGATION_TOKEN_RE =
  /不|没|未|别|莫|勿|甭|无法|无暇|算了|作罢|取消|暂停|停止|放弃|拒绝|改天再|下次再说|以后再说|来不及/g;
const POST_VERBAL_POTENTIAL_RE =
  /^(?:不了|不成|不动|不完|不好|不上|不出|不起|不住|不下|不掉|不开|不着|不得)/;
const EXPLICIT_PIVOT_PREFIX_RE =
  /^(?:只(?:是|要|能|会|好)?|而是|反而|反倒|改成|改(?!天)|换成|换去|但(?:是)?|不过|可是|却|然后|接着|还是)/;
const COORD_VERB_CONJ_RE = /^(?:、|和|或(?:者)?(?:是)?|与|以及|及|并且|而且|并|又)/;
const IMMEDIATE_VP_ADVERB_PREFIX_RE =
  /^(?:一起|一块儿?|一同|一道|共同|独自|自己|单独|亲自|顺便|直接|马上|立刻|赶紧|赶快|干脆|索性|特意|专门|随便|稍微|尽量|努力|继续|接着|好好|认真|重新|还要|还得|还是|要|想|会|能|可以|准备|打算|再|先|也|还|又|就|才|都|多|少|早|晚|快|慢)+/;
const OPEN_PERSON_NAME_NP_RE =
  /^(?:[小老阿大][\u4e00-\u9fa5]{1,2}|(?![画看看玩说说聊聊听写读算想想试试走跑跳])([\u4e00-\u9fa5])\1|[\u4e00-\u9fa5]{1,3}(?:老师|同学|朋友|叔叔|阿姨|爷爷|奶奶|外公|外婆|姥姥|姥爷|哥哥|姐姐|弟弟|妹妹|教练|医生|队长|班长|园长|校长))(?:们)?/;
const COMITATIVE_PERSON_NP_RE = new RegExp(
  `^(?:(?:小朋友们?|小伙伴们?|好朋友们?|同学们?|朋友们?|老师们?|家人们?|全家(?:人)?|一家人|家里人|妈妈|爸爸|爷爷|奶奶|外公|外婆|姥姥|姥爷|哥哥|姐姐|弟弟|妹妹|叔叔|阿姨|舅舅|姑姑|爸妈|父母|大家|小可|孩子们?|咱们|我们|你们|他们|她们|它们|你|我|他|她|它)(?:们)?|${OPEN_PERSON_NAME_NP_RE.source.slice(1)})`,
);
const COMITATIVE_PREP_FULL_RE = new RegExp(
  `^[和跟同与陪带](?:(?:(?![去来]|一起|一块|一同|一道|共同)[^\\s，,。.！!？?、；;：:不没未别莫勿甭去来]{1,8}?(?:一起|一块儿?|一同|一道|共同))|(?:(?:我|你|他|她|它|咱们|我们|你们|他们|她们)(?:们)?(?:的|家|家的)?)?(?:${COMITATIVE_PERSON_NP_RE.source.slice(1)})(?:一起|一块儿?|一同|一道|共同)?)`,
);
const LOCATIVE_ANAPHORA_PREFIX_RE = /^(?:那里|那儿|那边|这里|这儿|这边)/;
const EXPLICIT_ANAPHORA_PRONOUN_RE =
  /(?:那里|那儿|那边|这里|这儿|这边)|(?:这|那)(?:[0-9一二两三四五六七八九十百千万半几]+)?(?:个|些|事|件事|件|种|类|样|首|篇|本|页|章|段|句|遍|次|场|回|局|盘|支|曲|集|部|道|题|幅|张|块|条|只|颗|套|双|杯|碗|口|趟|下|会儿|阵子)/;
const MODAL_SWITCH_NON_DIR_RE =
  /^(?:要|想|先|再|就|直接|准备|打算|还得|还要|只想|只要)/;
const POST_VERBAL_DIRECTIONAL_COMPLEMENT_RE =
  /^(?:[上下进出回过起开][来去]|[来去][了着过吧呀啊呢啦嘛哦哈]*$)/;
const DIRECTIONAL_ACTION_HEAD_RE =
  /^(?:一起|一块儿?|一同|一道|共同|要|想|会|能|先|再|就|才|都|也|还|直接|准备|打算|继续|还得|还要|只想|只要)*[去来](?:了|过)?[^\s，,。.！!？?、；;：:了着过吧呀啊呢啦嘛哦哈]/;
const SUBJECT_NP_PREFIX_RE = new RegExp(
  `^(?:(?:${COMITATIVE_PERSON_NP_RE.source.slice(1)})(?:的|家|家的)?|(?:这|那|每|全)(?:个|些|位|家|班)?)+`,
);
const AFTER_TIME_SUBJ_ADV_RE = new RegExp(
  `^(?:${SUBJECT_NP_PREFIX_RE.source.slice(1)})?(?:一起|一块儿?|一同|一道|共同|才|都|也|又|就|再|先|还|却|要|想|会|能|准备|打算)*`,
);
const LEADING_TIME_CLAUSE_HEAD_RE = new RegExp(`^(?:${PROMISE_TIME_RE.source})+`);
const NEGATOR_PREFIX_RE = /^(?:不|没|未|别|莫|勿|甭|无法|无暇)/;
const PRE_VERB_HELPERS = new Set([...'陪带给帮让教']);
const PIVOTAL_OR_ACCOMP_HELPERS = new Set([...'陪带给帮让教叫请领送接']);
const TRANSPORT_MANNER_VERBS = new Set([...'走跑飞爬跳骑坐乘开']);
const MOTION_ADJACENT_VERBS = new Set([...'走跑飞爬游跳滑骑坐乘开冲赶溜搬拿送寄']);
const ANAPHORIC_QUANTIFIER_OR_ADVERB_RE =
  /(?:那里|那儿|那边|这里|这儿|这边)|(?:这|那)(?:[0-9一二两三四五六七八九十百千万半几]+)?(?:个|些|事|件事|件|种|类|样|首|篇|本|页|章|段|句|遍|次|场|回|局|盘|支|曲|集|部|道|题|幅|张|块|条|只|颗|套|双|杯|碗|口|趟|圈|下|会儿?|阵子)?|(?:再|先|多|少|早|晚|快|慢|接着|继续|一直|好好|认真|一起|自己|亲自|随便|稍微)|[0-9一二两三四五六七八九十百千万半几]+(?:个|首|篇|本|页|章|段|句|遍|次|场|回|局|盘|支|曲|集|部|道|题|幅|张|块|条|只|颗|件|套|双|杯|碗|口|趟|圈|番|步|眼|下|会儿?|阵子|分钟|小时|天)?|会儿/g;
const UNIVERSAL_RETRACTION_VETO_RE =
  /^(?:还是|那还是|要不|不过|但是|可是|干脆|我看)?(?:算了|算了吧|还是算了|还是算了吧|作罢|取消|取消吧|不作数|不算数|骗你的|逗你的|开玩笑的|开玩笑啦|说着玩的|假的啦|改天吧|下次吧|以后再说|下次再说|改天再说|办不到|做不到)[呀啊哦啦呢吧嘛]*$/;
const ADVERSATIVE_NEG_VETO_RE =
  /^(?:不对|不是|但|但是|不过|可是|其实|恐怕|可惜|只是).*(?:不|没|未|别|无法|无暇|来不及)/;
const PREDICATE_AUX_STRIP_RE =
  /答应|保证|承诺|约定|约好|说好|准备|打算|想要|计划|决定|一定|只|而是|反而|反倒|改成|换成|还是|以及|并且|而且/g;
const PREDICATE_STOP_CHARS = new Set([
  ...'、小可我你他她它们孩子的了呢呀啊吧哦嘛啦哈给去来在有是和跟与或及并者以且替陪把被让到从向对里很真超最太都也还又就才要会能想说好可以行个一件事次点儿不没未别莫勿甭只改换不对但不过可是却再先多少',
]);

export type PredicateSpan = {
  clean: string;
  negated: boolean;
  verbs: string[];
  nonVerbCore: string[];
  exact2Tokens: string[];
};

export function isPurePromiseOrTimeLeadClause(sc: string): boolean {
  const cleaned = cleanPunct(sc);
  if (!cleaned) return false;
  if (isInterrogativeSubClause(sc)) return false;
  return GREETING_CLAUSE_RE.test(cleaned) || PURE_PROMISE_LEAD_RE.test(cleaned) || PURE_TIME_LEAD_RE.test(cleaned);
}

const NON_ACTION_QTY_NEG_MOD_RE =
  /(?:不到|不足|不止|不超过|不少于|不低于|不高于|不多于)(?=(?:半个?|个把|[百千万]把|(?:[0-9]+(?:\.[0-9]+)?|[零〇一二两三四五六七八九十百千万几多]+)(?:来)?)(?:个(?:半|多)?)?(?:秒钟?|刻钟|分钟?|小时|钟头|天|日|周|星期|礼拜|月|年|毫米|厘米|分米|千米|公里|米|里路|里地|里|站路|站地|步|圈|趟|遍|次|回))/g;

function normalizeNonActionQuantityNegations(s: string): string {
  return s.replace(/约莫/g, '大约').replace(NON_ACTION_QTY_NEG_MOD_RE, '大约');
}

function stripHarmlessNegation(raw: string): string {
  return normalizeNonActionQuantityNegations(cleanPunct(raw)).replace(HARMLESS_FIXED_NEG_RE, '');
}

function stripHarmlessNegationKeepPauseComma(raw: string): string {
  return normalizeNonActionQuantityNegations(
    raw
      .replace(/[\s，,。！!？?；;：:“”"‘’'（）()【】\[\]—\-~～·]/g, '')
      .replace(/(?<![0-9])\.|\.(?![0-9])/g, ''),
  ).replace(HARMLESS_FIXED_NEG_RE, '');
}

function countClauseNegations(raw: string): number {
  const stripped = stripHarmlessNegation(stripEmbeddedComitativeRelClauses(raw)).replace(LEADING_CONJ_BUGUO_RE, '');
  return (stripped.match(CLAUSE_NEGATION_TOKEN_RE) ?? []).length;
}

export function maskNonVerbCompounds(raw: string): string {
  const withoutAux = raw.replace(/打算/g, '〇〇');
  return withoutAux.replace(PURE_NOUN_COMPOUND_RE, (m) => '〇'.repeat([...m].length));
}

export function extractActionVerbsFromText(raw: string): string[] {
  const masked = maskNonVerbCompounds(raw);
  return ACTION_VERBS.filter((v) => masked.includes(v));
}

function hasFollowingPredicate(afterPrefix: string): boolean {
  if (!afterPrefix) return false;
  if (extractActionVerbsFromText(afterPrefix).length > 0) return true;
  return DIRECTIONAL_ACTION_HEAD_RE.test(afterPrefix);
}

/**
 * P1-01-A Round-15: 并列连词（和/或/与/及/并/又）仅在其后【紧跟】（可选状语副词后第 0 个字即为）新动作动词或方向谓词时才切分并列 VP，
 * 彻底杜绝：
 * 1) 地名/专名内部含「和」（如「颐和园」切出「和园学滑冰」）；
 * 2) 伴随介词短语「和妈妈一起学滑冰」被误当成并列谓词切断前置否定作用域！
 */
const QTY_MODIFIER_PREFIX_SRC =
  '(?:至少|起码|最少|至多|最多|顶多|大约|大概|约莫|约|差不多|将近|快要|足足|整整|满满|刚好|正好|恰好|超过|不止|不到|不足)';
const SEPARABLE_INFIX_ATOM_SRC =
  `(?:[了过着上]|${QTY_MODIFIER_PREFIX_SRC}|个把|[百千万]把|[0-9零〇一二两三四五六七八九十百千万]+来|[0-9]+(?:\\.[0-9]+)?|[零〇一二两三四五六七八九十百千万半几多这那好大小整长短]+|(?:个|些|点儿?|会儿?|阵子?|下|口|眼|张|幅|首|支|场|局|盘|次|趟|回|遍|圈|步|声|句|番|秒钟?|刻钟|分钟?|小时|钟头|天|日|周|星期|礼拜|月|年|毫米|厘米|分米|千米|公里|米|里路|里地|里|站路|站地))`;
const SEPARABLE_INFIX_SRC = `${SEPARABLE_INFIX_ATOM_SRC}+的?`;
const PURPOSE_VP_COMPOUND_RE = new RegExp(
  `^(?:参加|参观|参与|出席|举办|举行|组织|报名|报到|集合|会合|汇合|碰头|碰面|见面|会面|团聚|叙旧|道别|告别|聚会|聚餐|开会|上课|上学|上班|自习|值日|排练|排队|训练|彩排|庆祝|体验|欣赏|观赏|浏览|调查|研究|讨论|交流|分享|展示|展览|展出|汇报|演讲|主持|领奖|颁奖|散步|漫步|溜弯|遛弯|兜风|散心|透气|乘凉|纳凉|避暑|发呆|谈心|聊天|赏月|赏雪|踏青|登高|观光|写生|取景|溜达|转悠|闲逛|野餐|露营|春游|秋游|郊游|旅游|旅行|探望|看望|拜访|采访|访问|接送|等待|等候|休息|放松|活动|锻炼|热身|午睡|午休|吃饭|用餐|购物|买菜|买东西|借书|还书|拍照|合影|合照|录像|打卡|执勤|比赛|参赛|观赛|拔河|捉迷藏|踢毽子|丢沙包|跳皮筋|加油|助威|([\\u4e00-\\u9fa5])(?:一|了)\\1|(?![妈爸爷奶哥姐弟妹叔姨姑舅婶姥])([\\u4e00-\\u9fa5])\\2(?=[了着吧呀啊呢啦嘛哦哈]|$)|(?![上下里外内中前后左右旁边的地得着了过])[\\u4e00-\\u9fa5](?:了|过|上)?(?:${QTY_MODIFIER_PREFIX_SRC})?(?:个)?(?:个把|[百千万]把|[0-9零〇一二两三四五六七八九十百千万]+来|[0-9]+(?:\\.[0-9]+)?|[零〇一二两三四五六七八九十百千万半几多好大小整]+)+(?:个(?:半|多)?)?(?:圈|趟|遍|次|回|下|会儿?|阵子?|番|步|眼|秒钟?|刻钟|分钟?|小时|钟头|天|日|千米|公里|厘米|米|里路|里地|里)|(?:走|转|绕|兜|逛|溜|迈|踏|踱|晃|待|呆|歇|躺|站|坐|瞧|望)(?=[0-9零〇一二两三四五六七八九十百半几多个这那了着过一]|${QTY_MODIFIER_PREFIX_SRC}|$))`,
);

const PURPOSE_AFTER_PLACE_CHAR_SET = new Set([...'走转绕兜逛溜迈踏踱晃待呆歇躺站瞧望约']);
const KINSHIP_REDUP_CHAR_SET = new Set([...'妈爸爷奶哥姐弟妹叔姨姑舅婶姥']);

const PLACE_COMPOUND_PROTECT_RE =
  /公园|幼儿园|游乐园|游乐场|动物园|植物园|颐和园|圆明园|工业园|创业园|产业园|科技园|软件园|花园|校园|果园|菜园|茶园|庄园|家园|乐园|园区|学校|小学|中学|大学|教室|走廊|走道|人行道|操场|广场|转盘|商场|超市|书店|商店|饭店|酒店|餐厅|食堂|医院|诊所|银行|邮局|车站|火车站|高铁站|汽车站|地铁站|公交站|中转站|服务站|收费站|加油站|空间站|机场|码头|博物馆|图书馆|海洋馆|科技馆|体育馆|美术馆|展览馆|游泳馆|少年宫|文化宫|电影院|剧院|体育场|足球场|篮球场|滑冰场|滑雪场|游泳池|泳池|办公室|会议室|实验室|画室|琴房|健身房/g;
const PLACE_EXACT_RE = new RegExp(`^(?:${PLACE_COMPOUND_PROTECT_RE.source})$`);
const COMITATIVE_MULTI_PERSON_EXACT_RE = new RegExp(`^(?:${COMITATIVE_PERSON_NP_RE.source.slice(1)})+$`);
const CHINESE_SURNAME_PERSON_RE =
  /^[赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛范彭郎鲁韦马苗凤方俞任袁柳史唐费薛雷贺倪汤滕殷罗毕郝安常于时傅齐康伍余元顾孟黄穆萧尹姚邵汪祁毛狄米明戴谈宋庞熊纪舒屈项祝董梁杜阮蓝席季贾江童颜郭梅盛林钟徐邱骆高夏蔡田樊胡凌霍万柯卢莫房干解应丁邓单杭洪包左石崔吉龚程邢裴陆荣翁羊惠曲封储靳段富焦巴牧山谷车侯全班秋仲伊宫宁仇甘厉祖武刘景詹叶司黎白蒲从索赖卓蒙池乔胥苍双闻党翟谭劳姬申冉桑桂牛边燕尚温庄晏柴阎连习艾容向古易戈廖居衡步耿满匡国文寇广欧沃蔚越隆师巩聂晁敖冷辛简饶曾沙养须丰关相查荆红游权盖公][\u4e00-\u9fa5]{1,2}$/;
const PERSON_DEM_MOD_PREFIX_SRC =
  '(?:(?:这|那|哪|每|某|另|其[中他])?(?:[0-9一二两三四五六七八九十半几多]+)?(?:个|位|名|群|些|对|双)?(?:新来?的?|隔壁|同班|邻班|外班|高年级|低年级|好|小|大|老|男|女|年轻)*)';
const REL_CLAUSE_PERSON_HEAD_RE = new RegExp(
  `^(?:${PERSON_DEM_MOD_PREFIX_SRC}(?:(?:${COMITATIVE_PERSON_NP_RE.source.slice(1)})+|(?:同桌|邻居|室友|队友|搭档|伙伴|玩伴|同伴|亲戚|客人|大人|家长|班主任|辅导员|管理员|饲养员|讲解员|导游|司机|保安|护士|警察|医生|教练|队长|班长|组长|委员|课代表|园长|校长|伯伯|婶婶|姑妈|姨妈|舅妈|表哥|表姐|表弟|表妹|堂哥|堂姐|堂弟|堂妹|宝宝|男孩|女孩|男生|女生|老人|老爷爷|老奶奶|小孩|儿童|孩子|少年|青年|姑娘|小伙子?|学生|师父|师傅|主人|网友|笔友|球友|棋友|校友|小狗|小猫|小兔)(?:们)?))$`,
);
const OPEN_GIVEN_NAME_EXCLUDE_RE =
  /^(?:故事|笑话|游戏|玩具|动画|漫画|作业|绘本|电影|电视|音乐|节目|手工|积木|拼图|折纸|贴纸|橡皮|铅笔|水彩|蜡笔|苹果|香蕉|西瓜|草莓|蛋糕|面包|饼干|牛奶|果汁|零食|衣服|裙子|裤子|帽子|书包|雨伞|礼物|奖品|照片|图片|视频|天气|声音|颜色|名字|地方|东西|时候|事情|问题|办法|主意|秘密|早上|早晨|清晨|上午|中午|正午|下午|午后|晚上|傍晚|夜晚|深夜|半夜|今天|今日|明天|明日|后天|大后天|昨天|昨日|前天|今早|明早|今晚|明晚|周末|寒假|暑假|春节|过年|国庆|元旦|五一|(?:这|那|本|上|下)个?(?:周|星期|礼拜|月)|(?:今|明|去|前|后)年|(?:周|星期|礼拜)[一二三四五六日天])|(?:公园|花园|校园|果园|菜园|庄园|乐园|园区|操场|广场|商场|冰场|球场|考场|赛场|市场|机场|剧场|学校|小学|中学|大学|教室|画室|琴房|病房|书房|厨房|医院|诊所|电影院|剧院|书店|商店|饭店|酒店|超市|车站|码头|泳池|少年宫|文化宫|博物馆|图书馆|科技馆|体育馆|美术馆|海洋馆|游泳馆)$/;

const SEPARABLE_VO_INFIX_RE = new RegExp(
  `^(?:散${SEPARABLE_INFIX_SRC}步|漫${SEPARABLE_INFIX_SRC}步|溜${SEPARABLE_INFIX_SRC}弯|遛${SEPARABLE_INFIX_SRC}弯|兜${SEPARABLE_INFIX_SRC}风|透${SEPARABLE_INFIX_SRC}气|散${SEPARABLE_INFIX_SRC}心|乘${SEPARABLE_INFIX_SRC}凉|纳${SEPARABLE_INFIX_SRC}凉|合${SEPARABLE_INFIX_SRC}(?:影|照)|发${SEPARABLE_INFIX_SRC}呆|谈${SEPARABLE_INFIX_SRC}(?:心|天|话)|歇${SEPARABLE_INFIX_SRC}(?:脚|气)|报${SEPARABLE_INFIX_SRC}(?:名|到)|开${SEPARABLE_INFIX_SRC}会|上${SEPARABLE_INFIX_SRC}(?:课|学|班)|排${SEPARABLE_INFIX_SRC}(?:队|练)|野${SEPARABLE_INFIX_SRC}餐|露${SEPARABLE_INFIX_SRC}营|打${SEPARABLE_INFIX_SRC}卡|观${SEPARABLE_INFIX_SRC}(?:光|赛)|参${SEPARABLE_INFIX_SRC}(?:赛|展|观|加)|见${SEPARABLE_INFIX_SRC}面|碰${SEPARABLE_INFIX_SRC}头|会${SEPARABLE_INFIX_SRC}合|聚${SEPARABLE_INFIX_SRC}(?:会|餐))`,
);

function isPurposeVpHead(s: string): boolean {
  if (!s) return false;
  if (PURPOSE_VP_COMPOUND_RE.test(s) || SEPARABLE_VO_INFIX_RE.test(s)) return true;
  const chs = [...s];
  // AAB 离合词重叠（如「散散步 -> 散步」「透透气 -> 透气」「拍拍照 -> 拍照」「溜溜弯 -> 溜弯」）
  if (chs.length >= 3 && chs[0] === chs[1] && !KINSHIP_REDUP_CHAR_SET.has(chs[0]!)) {
    const collapsed = chs[0]! + chs.slice(2).join('');
    if (PURPOSE_VP_COMPOUND_RE.test(collapsed) || SEPARABLE_VO_INFIX_RE.test(collapsed)) return true;
    const maskedCol = maskNonVerbCompounds(collapsed);
    const firstCol = [...maskedCol][0] ?? '';
    if (ACTION_VERB_SET.has(firstCol) || PURPOSE_AFTER_PLACE_CHAR_SET.has(firstCol)) return true;
  }
  return false;
}

function isImmediateCoreVerbHead(s: string): boolean {
  if (!s) return false;
  const strippedAdv = s.replace(IMMEDIATE_VP_ADVERB_PREFIX_RE, '');
  if (!strippedAdv) return false;
  if (DIRECTIONAL_ACTION_HEAD_RE.test(strippedAdv) || isPurposeVpHead(strippedAdv)) return true;
  const masked = maskNonVerbCompounds(strippedAdv);
  const firstCh = [...masked][0] ?? '';
  return ACTION_VERB_SET.has(firstCh) || PURPOSE_AFTER_PLACE_CHAR_SET.has(firstCh);
}

function isImmediateVpOrPreverbalPpHead(s: string): boolean {
  if (!s) return false;
  let rest = s;
  for (let k = 0; k < 2; k += 1) {
    const prev = rest;
    rest = rest.replace(LEADING_TIME_CLAUSE_HEAD_RE, '').replace(IMMEDIATE_VP_ADVERB_PREFIX_RE, '');
    if (rest === prev) break;
  }
  if (!rest) return false;
  if (isImmediateCoreVerbHead(rest)) return true;
  if (NEGATOR_PREFIX_RE.test(rest)) {
    const afterNeg = rest.replace(NEGATOR_PREFIX_RE, '');
    if (isImmediateCoreVerbHead(afterNeg)) return true;
  }
  const ppMatch = /^(?:在|到|往|向|从|给|替|把|将)([^\s，,。.！!？?、；;：:]{1,22})(.*)$/.exec(rest);
  if (ppMatch) {
    const objChars = [...ppMatch[1]!];
    for (let cut = 1; cut <= objChars.length; cut += 1) {
      if (objChars[cut - 1] === '的') continue;
      const afterObj = objChars.slice(cut).join('') + (ppMatch[2] ?? '');
      if (!afterObj) {
        if (/^(?:在|到)(?:[\u4e00-\u9fa5]{1,6}的)?(?:家|学校|公园|教室|冰场|操场|医院|图书馆|动物园|游乐园|湖边|河边)[里外]?$/.test(rest)) {
          return true;
        }
        continue;
      }
      if (isImmediateCoreVerbHead(afterObj) || /^[去来]/.test(afterObj)) return true;
      if (NEGATOR_PREFIX_RE.test(afterObj) && isImmediateCoreVerbHead(afterObj.replace(NEGATOR_PREFIX_RE, ''))) {
        return true;
      }
    }
  }
  return false;
}

type ComitativePrepDetail = {
  matched: string;
  projected: string;
  hasRelClause: boolean;
};

function isRelClausePersonHead(headNp: string, allowOpenGivenName = false): boolean {
  if (!headNp || headNp === '画' || PLACE_EXACT_RE.test(headNp)) return false;
  if (REL_CLAUSE_PERSON_HEAD_RE.test(headNp) || CHINESE_SURNAME_PERSON_RE.test(headNp)) return true;
  if (
    allowOpenGivenName &&
    /^[\u4e00-\u9fa5]{2,3}$/.test(headNp) &&
    !/[不没未别莫勿甭去来在到从往向给替把将被和跟与或但只的了着过吗呢吧呀啊啦哦会能要想]/.test(headNp) &&
    !OPEN_GIVEN_NAME_EXCLUDE_RE.test(headNp)
  ) {
    return true;
  }
  return false;
}

function isCoordinatedRelClausePersonGroup(headGroup: string, allowOpenGivenName = false): boolean {
  if (!headGroup) return false;
  if (isRelClausePersonHead(headGroup, allowOpenGivenName)) return true;
  const parts = headGroup.split(/(?:、|和|跟|与|以及|还有|及)/);
  return parts.length >= 2 && parts.every((p) => Boolean(p) && isRelClausePersonHead(p, allowOpenGivenName));
}

function relModifierHasClausePredicate(relMod: string): boolean {
  if (!relMod) return false;
  if (/(?:不|没|未|别|莫|勿|甭|无法|无暇|[会能要想去来在有爱喜怕讨厌担忘记])/.test(relMod)) return true;
  if (new RegExp(PROMISE_TIME_RE.source).test(relMod)) return true;
  return extractActionVerbsFromText(relMod).length > 0;
}

function projectCoordinatedComitativeGroup(
  candidateNp: string,
  hasYiqi: boolean,
): { projectedNp: string; hasRelClause: boolean } | null {
  // 形态 A：并列项各自可选携带「定语从句+的」（如「不怕冷的小明和小红」「小明和不怕冷的小红」「不怕冷的小明和会画画的小红」）
  const tokens = candidateNp.split(/(、|和|跟|与|以及|还有|及)/);
  if (tokens.length >= 3 && tokens.length % 2 === 1) {
    let allValid = true;
    let anyClauseRel = false;
    const projParts: string[] = [];
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const tok = tokens[idx]!;
      if (idx % 2 === 1) {
        projParts.push(tok);
        continue;
      }
      if (!tok) {
        allValid = false;
        break;
      }
      const d = tok.lastIndexOf('的');
      if (d > 0) {
        const rm = tok.slice(0, d);
        const hd = tok.slice(d + 1);
        const cr = relModifierHasClausePredicate(rm);
        if (!isRelClausePersonHead(hd, cr)) {
          allValid = false;
          break;
        }
        if (cr) anyClauseRel = true;
        projParts.push(cr ? hd : tok);
      } else {
        if (!isRelClausePersonHead(tok, anyClauseRel)) {
          allValid = false;
          break;
        }
        projParts.push(tok);
      }
    }
    if (allValid && candidateNp.includes('的')) {
      return { projectedNp: projParts.join(''), hasRelClause: anyClauseRel };
    }
  }

  // 形态 B：单个（可含并列谓词的）定语从句辖制单个或并列人物中心语（如「不怕冷和不怕累的小明」「不怕冷的小明和小红」）
  const deIdx = candidateNp.lastIndexOf('的');
  if (deIdx <= 0) return null;
  const relMod = candidateNp.slice(0, deIdx);
  const headGroup = candidateNp.slice(deIdx + 1);
  if (
    !headGroup ||
    headGroup === '画' ||
    /[不没未别莫勿甭去来或但只]/.test(headGroup) ||
    PLACE_EXACT_RE.test(headGroup)
  ) {
    return null;
  }
  if (/(?:的(?:[小老阿大][\u4e00-\u9fa5]{1,2}|(?:这|那)[个位名][\u4e00-\u9fa5]{1,5}|妈妈|爸爸|老师|同学|朋友|[\u4e00-\u9fa5]{2,3}))[在到从往向给替把将去来找约陪带]/.test(relMod)) {
    return null;
  }
  const isClauseRel = relModifierHasClausePredicate(relMod);
  if (isClauseRel && !hasYiqi && !isCoordinatedRelClausePersonGroup(headGroup, true)) {
    return null;
  }
  if (!hasYiqi && !isCoordinatedRelClausePersonGroup(headGroup, isClauseRel) && !COMITATIVE_MULTI_PERSON_EXACT_RE.test(headGroup)) {
    if ([...headGroup].length > 8) return null;
    const headMask = buildPureNounMask(headGroup);
    const headChars = [...headGroup];
    if (headChars.some((c, idx) => !headMask[idx] && ACTION_VERB_SET.has(c))) return null;
  }
  return {
    projectedNp: isClauseRel ? headGroup : candidateNp,
    hasRelClause: isClauseRel,
  };
}

function matchComitativePrepDetail(rest: string, isClauseOrConjInitial: boolean): ComitativePrepDetail | null {
  if (!rest || !/^[和跟同与陪带]/.test(rest)) return null;

  const afterPrep = [...rest].slice(1);
  if (!afterPrep.length) return null;
  const afterPrepStr = afterPrep.join('');
  const nounMask = buildPureNounMask(afterPrepStr);

  // 1) 优先匹配无「的」的裸伴随人物短语（如「跟妈妈去买不甜的面包吃」「和爸爸妈妈一起去滑冰」「和李明去滑冰」），
  //    一旦裸人物短语后已紧跟主句谓词（如「去买...」「去听...」「在冰场滑冰」），绝不越界吞并后续宾语定语从句！
  if (
    !/^[去来在到从往向给替把将被]/.test(afterPrepStr) &&
    !NEGATOR_PREFIX_RE.test(afterPrepStr) &&
    !EXPLICIT_PIVOT_PREFIX_RE.test(afterPrepStr) &&
    !LEADING_TIME_CLAUSE_HEAD_RE.test(afterPrepStr) &&
    !IMMEDIATE_VP_ADVERB_PREFIX_RE.test(afterPrepStr) &&
    (nounMask[0] || !ACTION_VERB_SET.has(afterPrep[0]!))
  ) {
    const maxBareLen = Math.min(12, afterPrep.length - 1);
    for (let len = maxBareLen; len >= 1; len -= 1) {
      const bareNp = afterPrep.slice(0, len).join('');
      if (bareNp.includes('的')) continue;
      if (/[\s，,。.！!？?；;：:不没未别莫勿甭去来或但只]/.test(bareNp)) continue;
      if (/(?:一起|一块儿?|一同|一道|共同)$/.test(bareNp)) continue;
      if (PLACE_EXACT_RE.test(bareNp) || bareNp === '画') continue;

      const tail = afterPrep.slice(len).join('');
      // 若紧跟并列人物连接词+带「的」定语人物（如「跟小明和不怕冷的小红去滑冰」），交由下方含「的」并列分支整体处理！
      if (/^(?:、|和|跟|与|以及|还有|及)[^，,。.！!？?；;：:]{1,16}的/.test(tail)) continue;
      const yiqiMatch = /^(?:一起|一块儿?|一同|一道|共同)/.exec(tail);
      const tailAfterYiqi = yiqiMatch ? tail.slice(yiqiMatch[0].length) : tail;
      // 若紧接的是「V+的」（如「跟妈妈教的学生去滑冰」中的「教的」），说明 bareNp 是内嵌定语从句主语而非完整伴随宾语，留给下方 deIdx>0 分支处理！
      if (!yiqiMatch && /^[\u4e00-\u9fa5]{1,3}的/.test(tailAfterYiqi)) continue;
      if (!isImmediateVpOrPreverbalPpHead(tailAfterYiqi)) continue;

      if (!yiqiMatch && !COMITATIVE_MULTI_PERSON_EXACT_RE.test(bareNp) && !isCoordinatedRelClausePersonGroup(bareNp)) {
        if ([...bareNp].length > 8 || /[、和跟与及并]/.test(bareNp)) continue;
        if (!isClauseOrConjInitial && !isRelClausePersonHead(bareNp)) {
          const headMask = buildPureNounMask(bareNp);
          const headChars = [...bareNp];
          if (headChars.some((c, idx) => !headMask[idx] && ACTION_VERB_SET.has(c))) continue;
        }
        if (isClauseOrConjInitial && /^(?:喜欢|讨厌|害怕|担心|希望|觉得|以为|知道|认识|记得|忘记|相信|同意)/.test(bareNp)) {
          continue;
        }
      }
      const yiqiStr = yiqiMatch ? yiqiMatch[0] : '';
      const matched = `${rest[0]!}${bareNp}${yiqiStr}`;
      return { matched, projected: matched, hasRelClause: false };
    }
  }

  // 2) 匹配含「的」的定语修饰伴随人物短语（含多人并列与介词处所状语，如「跟不怕冷的小明和小红一起去滑冰」「跟会画画的小宇在冰场滑冰」）
  const maxNameLen = Math.min(28, afterPrep.length - 1);
  for (let len = maxNameLen; len >= 2; len -= 1) {
    const candidateNp = afterPrep.slice(0, len).join('');
    if (!candidateNp.includes('的')) continue;
    if (/[\s，,。.！!？?；;：:]/.test(candidateNp)) continue;
    if (/(?:一起|一块儿?|一同|一道|共同)$/.test(candidateNp)) continue;
    if (PLACE_EXACT_RE.test(candidateNp)) continue;

    const tail = afterPrep.slice(len).join('');
    const yiqiMatch = /^(?:一起|一块儿?|一同|一道|共同)/.exec(tail);
    const tailAfterYiqi = yiqiMatch ? tail.slice(yiqiMatch[0].length) : tail;
    const projInfo = projectCoordinatedComitativeGroup(candidateNp, Boolean(yiqiMatch));
    if (!projInfo) continue;

    const vpHeadOk =
      isImmediateVpOrPreverbalPpHead(tailAfterYiqi) ||
      (projInfo.hasRelClause &&
        isCoordinatedRelClausePersonGroup(projInfo.projectedNp, true) &&
        cleanPunct(tailAfterYiqi).length >= 1 &&
        !/^(?:的|们|家|老师|同学|朋友|叔叔|阿姨|爷爷|奶奶|外公|外婆|姥姥|姥爷|哥哥|姐姐|弟弟|妹妹|教练|医生|队长|班长|园长|校长|妈妈|爸爸|家长|同桌|邻居|室友|队友|搭档|伙伴|玩伴|同伴|伯伯|婶婶|姑妈|姨妈|舅妈|男孩|女孩|男生|女生|小朋友|小伙伴|、|和|跟|与|以及|还有|及)/.test(
          tailAfterYiqi,
        ));
    if (!vpHeadOk) continue;

    const yiqiStr = yiqiMatch ? yiqiMatch[0] : '';
    return {
      matched: `${rest[0]!}${candidateNp}${yiqiStr}`,
      projected: `${rest[0]!}${projInfo.projectedNp}${yiqiStr}`,
      hasRelClause: projInfo.hasRelClause,
    };
  }
  return null;
}

function matchComitativePrepPrefix(rest: string, isClauseOrConjInitial: boolean): string | null {
  return matchComitativePrepDetail(rest, isClauseOrConjInitial)?.matched ?? null;
}

/**
 * P1-01-A Round-25: 将伴随人物短语内部的嵌入式定语关系从句投影剥离（如「跟不怕冷的小明去滑冰」->「跟小明去滑冰」，
 * 「跟会画画的小宇去滑冰」->「跟小宇去滑冰」），彻底阻断定语从句内部的否定词、动作词与时间词污染主句谓词极性和事实抽取！
 */
export function stripEmbeddedComitativeRelClauses(raw: string): string {
  if (!raw || !raw.includes('的')) return raw;
  const chars = [...raw];
  let out = '';
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    if ('和跟同与陪带'.includes(ch)) {
      const detail = matchComitativePrepDetail(chars.slice(i).join(''), true);
      if (detail && detail.hasRelClause) {
        out += detail.projected;
        i += [...detail.matched].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function startsWithImmediateVerbPhrase(afterConj: string): boolean {
  if (!afterConj) return false;
  if (COMITATIVE_PERSON_NP_RE.test(afterConj)) return false;
  let rest = afterConj;
  // 允许「或是和李明去滑冰」「或是和妈妈一起去滑冰」「或是一起去滑冰」中的开放伴随介词短语+状语副词前缀继续透传共享否定
  for (let round = 0; round < 3; round += 1) {
    const prev = rest;
    const comit = matchComitativePrepPrefix(rest, true);
    if (comit) rest = rest.slice(comit.length);
    rest = rest.replace(IMMEDIATE_VP_ADVERB_PREFIX_RE, '');
    if (rest === prev) break;
  }
  return isImmediateCoreVerbHead(rest);
}

const NUMERAL_BEFORE_APPROX_LAI_SET = new Set([...'0123456789零〇一二两三四五六七八九十百千万']);
const APPROX_LAI_TAIL_RE =
  /^来(?=[个只条次趟圈步天日周月年刻分秒小钟点阵番下岁米斤块页张幅本首遍回场局声口眼]|星期|礼拜)/;
const APPROX_POST_NUM_LAI_GLOBAL_RE =
  /(?<=[0-9零〇一二两三四五六七八九十百千万])来(?=[个只条次趟圈步天日周月年刻分秒小钟点阵番下岁米斤块页张幅本首遍回场局声口眼]|星期|礼拜)/g;

function isApproxNumeralLai(prevCh: string, restAtChar: string): boolean {
  return Boolean(prevCh) && NUMERAL_BEFORE_APPROX_LAI_SET.has(prevCh) && APPROX_LAI_TAIL_RE.test(restAtChar);
}

export function hasDirectionalActionInText(raw: string): boolean {
  const cleaned = cleanPunct(raw)
    .replace(PROMISE_TIME_RE, '')
    .replace(/[上下进出回过起开][来去]/g, '')
    .replace(APPROX_POST_NUM_LAI_GLOBAL_RE, '');
  return /[去来](?:了|过)?[^\s，,。.！!？?、；;：:了着过吧呀啊呢啦嘛哦哈]/.test(cleaned);
}

export type ParsedTimeScope = {
  days: Set<string>;
  weeks: Set<string>;
  periods: Set<string>;
  sessions: Set<string>;
};

const STRUCTURED_TIME_TOKEN_RE = new RegExp(
  `大后天|前天|后天|今早|今晨|今晚|今夜|今天|今日|明早|明晨|明晚|明夜|明天|明日|昨早|昨晨|昨晚|昨夜|昨天|昨日|(下个?|这|这个|本|上个?)?周末|(?:(下个?|这|这个|本|上个?)(?:周|星期|礼拜)|(下个?周|这周|本周|上个?周)(?:的)?(?:周|星期|礼拜)|(?:周|星期|礼拜))([一二三四五六日天])|(?:下个?|这个?|本|上个?)(?:周|星期|礼拜)|(?:下个?|这个?|本|上个?)月|明年|今年|去年|后年|前年|寒假|暑假|春节|过年|国庆|元旦|五一|早上|早晨|清晨|上午|一早|起床后|早饭后|早餐后|中午|正午|午饭后|午餐后|下午|午后|放学后|下课后|晚上|夜晚|夜里|傍晚|深夜|半夜|睡前|睡觉前|晚饭后|晚餐后|${CLOCK_TIME_TOKEN_SRC}|现在|此刻|马上|立刻|${REL_OFFSET_TOKEN_SRC}|前一?阵子|前段时间|刚才|刚刚|之前|以前|上次|上回|过一?阵子|过段时间|下次|下回|以后|将来|日后|回头|改天`,
  'g',
);

function normalizeChineseNumberStr(raw: string): string {
  if (!raw) return raw;
  if (/^[0-9]+(?:\.[0-9]+)?$/.test(raw)) return String(Number(raw));
  if (raw === '半') return '0.5';
  const digitMap: Record<string, number> = {
    零: 0,
    〇: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  if (raw.includes('点')) {
    const [intPart, fracPart, ...restParts] = raw.split('点');
    if (intPart && fracPart && restParts.length === 0) {
      const normInt = normalizeChineseNumberStr(intPart);
      const fracDigits = [...fracPart]
        .map((c) => (/[0-9]/.test(c) ? c : c in digitMap ? String(digitMap[c]!) : ''))
        .join('');
      if (/^[0-9]+$/.test(normInt) && fracDigits.length === [...fracPart].length) {
        return String(Number(`${normInt}.${fracDigits}`));
      }
    }
  }
  if ([...raw].every((c) => c in digitMap || c === '十' || c === '百' || c === '千' || c === '万')) {
    let total = 0;
    let cur = 0;
    let lastMult = 0;
    let sawZeroAfterMult = false;
    for (const ch of raw) {
      if (ch === '万') {
        const section = total + cur;
        total = (section || 1) * 10000;
        cur = 0;
        lastMult = 10000;
        sawZeroAfterMult = false;
      } else if (ch === '千') {
        total += (cur || 1) * 1000;
        cur = 0;
        lastMult = 1000;
        sawZeroAfterMult = false;
      } else if (ch === '百') {
        total += (cur || 1) * 100;
        cur = 0;
        lastMult = 100;
        sawZeroAfterMult = false;
      } else if (ch === '十') {
        total += (cur || 1) * 10;
        cur = 0;
        lastMult = 10;
        sawZeroAfterMult = false;
      } else if (ch === '零' || ch === '〇') {
        cur = 0;
        sawZeroAfterMult = true;
      } else {
        cur = digitMap[ch]!;
      }
    }
    if (cur > 0 && lastMult >= 100 && !sawZeroAfterMult) {
      total += cur * Math.floor(lastMult / 10);
    } else {
      total += cur;
    }
    return String(total);
  }
  return raw;
}

function normalizeRelOffsetUnit(raw: string): string {
  const u = raw.replace(/^个/, '');
  if (u === '天' || u === '日') return 'd';
  if (u === '周' || u === '星期' || u === '礼拜') return 'w';
  if (u === '月') return 'm';
  if (u === '年') return 'y';
  if (u === '小时' || u === '钟头') return 'h';
  if (u === '刻钟') return 'qtr';
  if (u.startsWith('分')) return 'min';
  if (u.startsWith('秒')) return 'sec';
  return 'seg';
}

const FIXED_REL_UNIT_SECONDS: Record<string, number> = {
  sec: 1,
  min: 60,
  qtr: 900,
  h: 3600,
  d: 86400,
  w: 604800,
};

function parseSingleRelAtom(atom: string): { unit: string; exactNum: number | null; rawQty: string } | null {
  const mGeba = /^个把(天|日|周|星期|礼拜|月|小时|钟头|分钟?|年)$/.exec(atom);
  if (mGeba) {
    return { unit: normalizeRelOffsetUnit(mGeba[1]!), exactNum: null, rawQty: '1~' };
  }
  const mMultBa = /^([百千万])把(天|日|周|个?星期|个?礼拜|个?月|年|个?小时|个?钟头|刻钟|分钟?|秒钟?)$/.exec(atom);
  if (mMultBa) {
    return {
      unit: normalizeRelOffsetUnit(mMultBa[2]!),
      exactNum: null,
      rawQty: `${normalizeChineseNumberStr(mMultBa[1]!)}~`,
    };
  }
  const mFenBan = new RegExp(`^(${EXACT_NUM_TOKEN_SRC})分半钟?$`).exec(atom);
  if (mFenBan) {
    const base = normalizeChineseNumberStr(mFenBan[1]!);
    const n = Number(base);
    return {
      unit: 'min',
      exactNum: Number.isFinite(n) ? n + 0.5 : null,
      rawQty: Number.isFinite(n) ? String(n + 0.5) : `${base}+0.5`,
    };
  }
  const mGe = new RegExp(`^(${NUM_TOKEN_SRC})个(半|多)(星期|礼拜|月|小时|钟头)$`).exec(atom);
  if (mGe) {
    const rawNum = mGe[1]!;
    const isApproxLai = rawNum.endsWith('来');
    const base = normalizeChineseNumberStr(isApproxLai ? rawNum.slice(0, -1) : rawNum);
    const n = Number(base);
    const isHalf = mGe[2] === '半' && !isApproxLai;
    return {
      unit: normalizeRelOffsetUnit(mGe[3]!),
      exactNum: isHalf && Number.isFinite(n) ? n + 0.5 : null,
      rawQty: isApproxLai ? `${base}~` : isHalf ? (Number.isFinite(n) ? String(n + 0.5) : `${base}+0.5`) : `${base}+`,
    };
  }
  const mHalf = /^半个?(天|日|周|星期|礼拜|月|年|小时|钟头)$/.exec(atom);
  if (mHalf) {
    return { unit: normalizeRelOffsetUnit(mHalf[1]!), exactNum: 0.5, rawQty: '0.5' };
  }
  const mStd = new RegExp(
    `^(${NUM_TOKEN_SRC})(天|日|周|个?星期|个?礼拜|个?月|年|个?小时|个?钟头|刻钟|分钟?|秒钟?|一?阵子|段时间)(半|多)?$`,
  ).exec(atom);
  if (mStd) {
    const rawNum = mStd[1]!;
    const isApproxLai = rawNum.endsWith('来');
    const base = normalizeChineseNumberStr(isApproxLai ? rawNum.slice(0, -1) : rawNum);
    const unit = normalizeRelOffsetUnit(mStd[2]!);
    const suffix = mStd[3];
    const n = Number(base);
    if (isApproxLai) {
      return { unit, exactNum: null, rawQty: `${base}~` };
    }
    if (suffix === '半') {
      return {
        unit,
        exactNum: Number.isFinite(n) ? n + 0.5 : null,
        rawQty: Number.isFinite(n) ? String(n + 0.5) : `${base}+0.5`,
      };
    }
    if (suffix === '多') {
      return { unit, exactNum: null, rawQty: `${base}+` };
    }
    return { unit, exactNum: Number.isFinite(n) ? n : null, rawQty: base };
  }
  return null;
}

function parseRelativeOffsetToken(tok: string): { sign: '+' | '-'; tokenKey: string } | null {
  let sign: '+' | '-' | null = null;
  let body = tok;
  if (body.startsWith('再过')) {
    sign = '+';
    body = body.slice(2);
  } else if (body.startsWith('过')) {
    sign = '+';
    body = body.slice(1);
  } else if (body.startsWith('前')) {
    sign = '-';
    body = body.slice(1);
  } else if (/(?:以后|之后|后)$/.test(body)) {
    sign = '+';
    body = body.replace(/(?:以后|之后|后)$/, '');
  } else if (/(?:以前|之前|前)$/.test(body)) {
    sign = '-';
    body = body.replace(/(?:以前|之前|前)$/, '');
  }
  if (!sign || !body) return null;

  const atomMatches = body.match(new RegExp(REL_SINGLE_UNIT_SRC, 'g'));
  if (atomMatches && atomMatches.length > 0) {
    const parsedAtoms = atomMatches
      .map((a) => parseSingleRelAtom(a))
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (parsedAtoms.length > 0) {
      const allExactFixed = parsedAtoms.every(
        (a) => a.exactNum !== null && Object.prototype.hasOwnProperty.call(FIXED_REL_UNIT_SECONDS, a.unit),
      );
      if (allExactFixed) {
        const totalSec = parsedAtoms.reduce(
          (acc, a) => acc + Math.round(a.exactNum! * FIXED_REL_UNIT_SECONDS[a.unit]!),
          0,
        );
        return { sign, tokenKey: `rel:${sign}s:${totalSec}` };
      }
      return {
        sign,
        tokenKey: `rel:${sign}raw:${parsedAtoms.map((a) => `${a.unit}:${a.rawQty}`).join('+')}`,
      };
    }
  }
  const fallback = parseSingleRelAtom(body);
  if (fallback) {
    return { sign, tokenKey: `rel:${sign}raw:${fallback.unit}:${fallback.rawQty}` };
  }
  return null;
}

function normalizeWeekMod(rawMod: string | undefined): 'last' | 'this' | 'next' | 'any' {
  if (!rawMod) return 'any';
  if (rawMod.startsWith('下')) return 'next';
  if (rawMod.startsWith('上')) return 'last';
  return 'this';
}

function normalizeWeekdayDigit(ch: string): string {
  const map: Record<string, string> = {
    一: '1',
    二: '2',
    三: '3',
    四: '4',
    五: '5',
    六: '6',
    日: '7',
    天: '7',
  };
  return map[ch] ?? ch;
}

function parseClockTimeToken(tok: string): string | null {
  let body = tok;
  let relMod = '';
  if (/(?:以后|之后|后)$/.test(body)) {
    relMod = 'after:';
    body = body.replace(/(?:以后|之后|后)$/, '');
  } else if (/(?:以前|之前|前)$/.test(body)) {
    relMod = 'before:';
    body = body.replace(/(?:以前|之前|前)$/, '');
  }
  body = body.replace(/[整正]$/, '');
  const m = new RegExp(`^(${CLOCK_HOUR_SRC})(?:点(?:钟)?|(?<!小)时)(.*)$`).exec(body);
  if (!m) return null;
  const hour = Number(normalizeChineseNumberStr(m[1]!));
  if (!Number.isInteger(hour) || hour < 0 || hour > 24) return null;
  const tail = (m[2] ?? '').trim();
  let min = 0;
  if (!tail) {
    min = 0;
  } else if (tail === '半') {
    min = 30;
  } else if (tail === '一刻') {
    min = 15;
  } else if (tail === '三刻') {
    min = 45;
  } else {
    const cleanMin = tail.replace(/分(?:钟)?$/, '').replace(/^[零〇]/, '') || '0';
    min = Number(normalizeChineseNumberStr(cleanMin));
    if (!Number.isInteger(min) || min < 0 || min >= 60) return null;
  }
  return `clk:${relMod}${hour}:${min}`;
}

export function parseClauseTimeScope(raw: string): ParsedTimeScope {
  const scope: ParsedTimeScope = {
    days: new Set(),
    weeks: new Set(),
    periods: new Set(),
    sessions: new Set(),
  };
  const proj = stripEmbeddedComitativeRelClauses(raw);
  if (!proj) return scope;
  const re = new RegExp(STRUCTURED_TIME_TOKEN_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(proj)) !== null) {
    const tok = m[0]!;
    if (tok === '大后天') {
      scope.days.add('d:+3');
    } else if (tok === '后天') {
      scope.days.add('d:+2');
    } else if (tok === '前天') {
      scope.days.add('d:-2');
    } else if (tok === '今早' || tok === '今晨') {
      scope.days.add('d:0');
      scope.periods.add('p:morning');
    } else if (tok === '今晚' || tok === '今夜') {
      scope.days.add('d:0');
      scope.periods.add('p:evening');
    } else if (tok === '今天' || tok === '今日') {
      scope.days.add('d:0');
    } else if (tok === '明早' || tok === '明晨') {
      scope.days.add('d:+1');
      scope.periods.add('p:morning');
    } else if (tok === '明晚' || tok === '明夜') {
      scope.days.add('d:+1');
      scope.periods.add('p:evening');
    } else if (tok === '明天' || tok === '明日') {
      scope.days.add('d:+1');
    } else if (tok === '昨早' || tok === '昨晨') {
      scope.days.add('d:-1');
      scope.periods.add('p:morning');
    } else if (tok === '昨晚' || tok === '昨夜') {
      scope.days.add('d:-1');
      scope.periods.add('p:evening');
    } else if (tok === '昨天' || tok === '昨日') {
      scope.days.add('d:-1');
    } else if (tok.endsWith('周末')) {
      const mod = normalizeWeekMod(m[1]);
      scope.days.add(`wkend:${mod}`);
      if (mod !== 'any') scope.weeks.add(`w:${mod}`);
    } else if (m[4]) {
      const mod = normalizeWeekMod(m[2] || m[3]);
      const wd = normalizeWeekdayDigit(m[4]);
      scope.days.add(`wd:${mod}:${wd}`);
      if (mod !== 'any') scope.weeks.add(`w:${mod}`);
    } else if (/^下个?(?:周|星期|礼拜)$/.test(tok)) {
      scope.weeks.add('w:next');
    } else if (/^(?:这个?|本)(?:周|星期|礼拜)$/.test(tok)) {
      scope.weeks.add('w:this');
    } else if (/^上个?(?:周|星期|礼拜)$/.test(tok)) {
      scope.weeks.add('w:last');
    } else if (/^下个?月$/.test(tok)) {
      scope.weeks.add('m:next');
    } else if (/^(?:这个?|本)月$/.test(tok)) {
      scope.weeks.add('m:this');
    } else if (/^上个?月$/.test(tok)) {
      scope.weeks.add('m:last');
    } else if (tok === '明年' || tok === '后年') {
      scope.weeks.add(`y:${tok}`);
    } else if (tok === '今年') {
      scope.weeks.add('y:this');
    } else if (tok === '去年' || tok === '前年') {
      scope.weeks.add(`y:${tok}`);
    } else if (/^(?:寒假|暑假|春节|过年|国庆|元旦|五一)$/.test(tok)) {
      scope.weeks.add(`vac:${tok}`);
    } else if (/^(?:早上|早晨|清晨|上午|一早|起床后|早饭后|早餐后)$/.test(tok)) {
      scope.periods.add('p:morning');
    } else if (/^(?:中午|正午|午饭后|午餐后)$/.test(tok)) {
      scope.periods.add('p:noon');
    } else if (/^(?:下午|午后|放学后|下课后)$/.test(tok)) {
      scope.periods.add('p:afternoon');
    } else if (/^(?:晚上|夜晚|夜里|傍晚|深夜|半夜|睡前|睡觉前|晚饭后|晚餐后)$/.test(tok)) {
      scope.periods.add('p:evening');
    } else if (/^(?:现在|此刻|马上|立刻)$/.test(tok)) {
      scope.sessions.add('s:now');
    } else if (/^(?:前一?阵子|前段时间|刚才|刚刚|之前|以前|上次|上回)$/.test(tok)) {
      scope.sessions.add('s:past');
    } else if (/^(?:过一?阵子|过段时间|下次|下回|以后|将来|日后|回头|改天)$/.test(tok)) {
      scope.sessions.add('s:next');
    } else {
      const clk = parseClockTimeToken(tok);
      if (clk) {
        scope.periods.add(clk);
      } else {
        const rel = parseRelativeOffsetToken(tok);
        if (rel) {
          scope.days.add(rel.tokenKey);
          scope.sessions.add(rel.sign === '+' ? 's:next' : 's:past');
        }
      }
    }
  }
  return scope;
}

function weekModsCompatible(m1: string, m2: string): boolean {
  if (m1 === m2) return true;
  // 裸「周末 / 周六」默认指向当前/即将到来的本周末/本周六，与「这周末 / 这周六」兼容，但与显式「下周末 / 上周末」互斥
  if ((m1 === 'any' && m2 === 'this') || (m1 === 'this' && m2 === 'any')) return true;
  return false;
}

function dayTokensCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.startsWith('wkend:') && b.startsWith('wkend:')) {
    return weekModsCompatible(a.slice(6), b.slice(6));
  }
  if (a.startsWith('wd:') && b.startsWith('wd:')) {
    const [, m1, d1] = a.split(':');
    const [, m2, d2] = b.split(':');
    return d1 === d2 && weekModsCompatible(m1!, m2!);
  }
  if (a.startsWith('wkend:') && b.startsWith('wd:')) {
    const m1 = a.slice(6);
    const [, m2, d2] = b.split(':');
    return (d2 === '6' || d2 === '7') && weekModsCompatible(m1, m2!);
  }
  if (a.startsWith('wd:') && b.startsWith('wkend:')) {
    return dayTokensCompatible(b, a);
  }
  return false;
}

function extractClockHourFromToken(clkTok: string): number | null {
  const m = /^clk:(?:after:|before:)?([0-9]+):[0-9]+$/.exec(clkTok);
  if (!m) return null;
  const h = Number(m[1]);
  return Number.isInteger(h) && h >= 0 && h <= 24 ? h : null;
}

function clockCompatibleWithSubPeriod(clkTok: string, subPeriod: string): boolean {
  const h = extractClockHourFromToken(clkTok);
  if (h === null) return true;
  if (subPeriod === 'p:morning') return h >= 0 && h <= 11;
  if (subPeriod === 'p:noon') return h === 1 || h === 11 || h === 12 || h === 13;
  if (subPeriod === 'p:afternoon') return (h >= 1 && h <= 6) || (h >= 12 && h <= 18);
  if (subPeriod === 'p:evening') return (h >= 0 && h <= 12) || (h >= 18 && h <= 24);
  return true;
}

function clockUnambiguouslyImpliesSubPeriod(clkTok: string, subPeriod: string): boolean {
  const h = extractClockHourFromToken(clkTok);
  if (h === null) return false;
  if (subPeriod === 'p:afternoon') return h >= 13 && h <= 17;
  if (subPeriod === 'p:evening') return (h >= 18 && h <= 24) || (h === 0);
  return false;
}

export function timeScopeSatisfiesExpectedAnchors(candTime: ParsedTimeScope, expTime: ParsedTimeScope): boolean {
  if (areTimeScopesDisjoint(expTime, candTime)) return false;
  if (expTime.days.size > 0 && candTime.days.size === 0) return false;
  if (expTime.weeks.size > 0 && candTime.weeks.size === 0 && candTime.days.size === 0) return false;
  if (expTime.sessions.size > 0 && candTime.sessions.size === 0) return false;
  if (expTime.periods.size > 0) {
    if (candTime.periods.size === 0) return false;
    const expClks = [...expTime.periods].filter((p) => p.startsWith('clk:'));
    const candClks = [...candTime.periods].filter((p) => p.startsWith('clk:'));
    if (expClks.length > 0 && !candClks.length) return false;
    const expSubs = [...expTime.periods].filter((p) => !p.startsWith('clk:'));
    if (expSubs.length > 0) {
      const candSubs = [...candTime.periods].filter((p) => !p.startsWith('clk:'));
      const hasSubBacking = expSubs.some(
        (sub) => candSubs.includes(sub) || candClks.some((clk) => clockUnambiguouslyImpliesSubPeriod(clk, sub)),
      );
      if (!hasSubBacking) return false;
    }
  }
  return true;
}

export function areTimeScopesDisjoint(a: ParsedTimeScope, b: ParsedTimeScope): boolean {
  // 1) 日期轴显式冲突（如「明天」vs「后天」、「明天晚上」vs「后天晚上」、「这周六」vs「下周六」）-> 严格互斥
  if (a.days.size > 0 && b.days.size > 0) {
    let anyDayCompat = false;
    for (const da of a.days) {
      for (const db of b.days) {
        if (dayTokensCompatible(da, db)) {
          anyDayCompat = true;
          break;
        }
      }
      if (anyDayCompat) break;
    }
    if (!anyDayCompat) return true;
  }
  // 2) 周次/月/年轴显式冲突（如「这周」vs「下周」，以及「今天/明天/昨天」相对具体日 vs 裸「下周/上周/下个月/明年」）-> 严格互斥
  if (a.weeks.size > 0 && b.weeks.size > 0) {
    const anyWeekCompat = [...a.weeks].some((w) => b.weeks.has(w));
    if (!anyWeekCompat) return true;
  }
  const hasNearRelativeDay = (s: ParsedTimeScope): boolean =>
    [...s.days].some((d) => d.startsWith('d:') || d.startsWith('rel:'));
  const hasDisjointMacroWeek = (s: ParsedTimeScope): boolean =>
    s.days.size === 0 &&
    [...s.weeks].some((w) => w === 'w:next' || w === 'w:last' || w.startsWith('m:') || w.startsWith('y:') || w.startsWith('vac:'));
  if ((hasNearRelativeDay(a) && hasDisjointMacroWeek(b)) || (hasNearRelativeDay(b) && hasDisjointMacroWeek(a))) {
    return true;
  }
  // 3) 时段轴与钟点轴：子时段（如「明早」vs「明晚」）与具体钟点（如「八点」vs「五点三十分后」）各自独立判交集；
  //    「明天早上」（p:morning, 无 clk）与「八点」（clk:8:0, 无 p:*）属于上下位细化关系，互不冲突！
  if (a.periods.size > 0 && b.periods.size > 0) {
    const aSub = [...a.periods].filter((p) => !p.startsWith('clk:'));
    const bSub = [...b.periods].filter((p) => !p.startsWith('clk:'));
    if (aSub.length > 0 && bSub.length > 0 && !aSub.some((p) => bSub.includes(p))) {
      return true;
    }
    const aClk = [...a.periods].filter((p) => p.startsWith('clk:'));
    const bClk = [...b.periods].filter((p) => p.startsWith('clk:'));
    if (aClk.length > 0 && bClk.length > 0 && !aClk.some((c) => bClk.includes(c))) {
      return true;
    }
    if (aSub.length > 0 && bClk.length > 0 && bSub.length === 0) {
      const anyCompat = aSub.some((sub) => bClk.some((clk) => clockCompatibleWithSubPeriod(clk, sub)));
      if (!anyCompat) return true;
    }
    if (bSub.length > 0 && aClk.length > 0 && aSub.length === 0) {
      const anyCompat = bSub.some((sub) => aClk.some((clk) => clockCompatibleWithSubPeriod(clk, sub)));
      if (!anyCompat) return true;
    }
  }
  // 4) 会话相对时间互斥（如「过几天 s:next」vs「前几天 s:past」、「今天/明天」vs「下次/改天/以前」）
  if (a.sessions.size > 0 && b.sessions.size > 0) {
    const anySessionCompat = [...a.sessions].some((s) => b.sessions.has(s));
    if (!anySessionCompat) return true;
  }
  const hasExplicitCalendarAnchor = (s: ParsedTimeScope): boolean => s.days.size > 0 || s.weeks.size > 0;
  const isPureNonNowSession = (s: ParsedTimeScope): boolean =>
    s.days.size === 0 && s.weeks.size === 0 && (s.sessions.has('s:next') || s.sessions.has('s:past'));
  if ((hasExplicitCalendarAnchor(a) && isPureNonNowSession(b)) || (hasExplicitCalendarAnchor(b) && isPureNonNowSession(a))) {
    return true;
  }
  if ((a.days.has('d:0') || a.sessions.has('s:now')) && b.sessions.has('s:next')) {
    return true;
  }
  if ((b.days.has('d:0') || b.sessions.has('s:now')) && a.sessions.has('s:next')) {
    return true;
  }
  return false;
}

/**
 * P1-01-A / P1-02 Round-12: 按独立动作动词、方向谓词与宾语边界切分单分句内的串联谓词：
 * 1) 精确识别「只/而是/改/但」转折、「和/或/并/又」并列动词、「不A要B」、「不A去公园/去打球/去学校」以及无连接词串联「不滑冰游泳」「写作业朗诵童话故事」；
 * 2) 纯名词复合词（如「游记」「游戏」「玩具」「动画片」「漫画」「学校」）整体掩码，严禁把「写游记」「阅读游记」中的「游」误拆为独立动词。
 */
function tokenizePredicateSegments(stripped: string): string[] {
  if (!stripped) return [];
  const chars = [...stripped];
  const charUtf16Offsets: number[] = [];
  let runningUtf16 = 0;
  for (const ch of chars) {
    charUtf16Offsets.push(runningUtf16);
    runningUtf16 += ch.length;
  }
  const stickyLeadingTimeRe = new RegExp(`(?:${PROMISE_TIME_RE.source})+`, 'y');
  const timeMask = new Array<boolean>(chars.length).fill(false);
  const auxAndTimeRe = new RegExp(`${PROMISE_TIME_RE.source}|${PREDICATE_AUX_STRIP_RE.source}`, 'g');
  let m: RegExpExecArray | null;
  while ((m = auxAndTimeRe.exec(stripped)) !== null) {
    const startCp = [...stripped.slice(0, m.index)].length;
    const lenCp = [...m[0]].length;
    for (let k = 0; k < lenCp && startCp + k < timeMask.length; k += 1) {
      timeMask[startCp + k] = true;
    }
  }
  const nounCompoundMask = buildPureNounMask(stripped);

  const isVerbAt = (idx: number): boolean => !nounCompoundMask[idx] && ACTION_VERB_SET.has(chars[idx]!);

  const segments: string[] = [];
  let segStart = 0;
  let seenAnyVerb = false;
  let seenLexicalMainVerb = false;
  let seenDirectionalVerb = false;
  let segNegatedDirectional = false;
  let seenObjectAfterVerb = false;
  let seenNonTimeContent = false;
  let seenNegInSeg = false;
  let segHasPivotalHelper = false;
  let segHasTransportManner = false;
  let comitativeGuardUntilIdx = -1;

  const flushAt = (cutIdx: number, inheritLeadingNeg = false): void => {
    const rawSeg = chars.slice(segStart, cutIdx).join('').trim();
    const seg = carrySharedNeg && rawSeg && countClauseNegations(rawSeg) === 0 ? `不${rawSeg}` : rawSeg;
    if (seg) segments.push(seg);
    segStart = cutIdx;
    carrySharedNeg = inheritLeadingNeg;
    seenAnyVerb = false;
    seenLexicalMainVerb = false;
    seenDirectionalVerb = false;
    segNegatedDirectional = false;
    seenObjectAfterVerb = false;
    seenNonTimeContent = false;
    seenNegInSeg = inheritLeadingNeg;
    segHasPivotalHelper = false;
    segHasTransportManner = false;
    comitativeGuardUntilIdx = -1;
  };

  let carrySharedNeg = false;

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const prevCh = i > segStart ? chars[i - 1]! : '';
    const rest = chars.slice(i).join('');

    if (!nounCompoundMask[i]) {
      const comitStr = matchComitativePrepPrefix(rest, !seenAnyVerb && !seenDirectionalVerb);
      if (comitStr) {
        // P1-01-A Round-16..20: 「和李明去滑冰 / 和妈妈一起继续学滑冰 / 跟爸爸一起去打球」属于伴随状语，锁定至伴随状语后的主谓词动词，严禁中途切断前置否定作用域！
        const afterComit = rest.slice(comitStr.length);
        const advMatch = IMMEDIATE_VP_ADVERB_PREFIX_RE.exec(afterComit);
        const guardLen = [...comitStr].length + (advMatch ? [...advMatch[0]].length : 0) + 1;
        comitativeGuardUntilIdx = Math.max(comitativeGuardUntilIdx, i + guardLen);
      }
    }
    const inComitativePrep = i < comitativeGuardUntilIdx;

    if (i > segStart) {
      const isSeqAfterHou =
        !inComitativePrep &&
        prevCh === '后' &&
        !timeMask[i - 1] &&
        (seenAnyVerb || seenDirectionalVerb) &&
        (isImmediateCoreVerbHead(rest) || (/^在/.test(rest) && hasFollowingPredicate(rest)));
      if (isSeqAfterHou) {
        flushAt(i, false);
      } else if ((seenAnyVerb || seenObjectAfterVerb || seenNegInSeg || seenNonTimeContent) && EXPLICIT_PIVOT_PREFIX_RE.test(rest)) {
        flushAt(i, false);
      } else if (
        !nounCompoundMask[i] &&
        !inComitativePrep &&
        (seenObjectAfterVerb || seenDirectionalVerb) &&
        COORD_VERB_CONJ_RE.test(rest)
      ) {
        const conjMatch = COORD_VERB_CONJ_RE.exec(rest)!;
        const conjTok = conjMatch[0];
        const afterConj = rest.slice(conjTok.length);
        if (startsWithImmediateVerbPhrase(afterConj)) {
          // P1-01-A Round-16..18: 「不会去公园或/或者/或是/或者是/、一起去滑冰」「不写作业和看电视」中共享前导否定同时辖制两侧并列项！
          const shareNeg = seenNegInSeg && /^(?:、|和|或(?:者)?(?:是)?|与|以及|及|并且|而且|并)$/.test(conjTok);
          flushAt(i, shareNeg);
        }
      } else if (
        !inComitativePrep &&
        prevCh !== '的' &&
        (seenObjectAfterVerb || seenNonTimeContent) &&
        (() => {
          stickyLeadingTimeRe.lastIndex = charUtf16Offsets[i]!;
          return stickyLeadingTimeRe.test(stripped);
        })()
      ) {
        stickyLeadingTimeRe.lastIndex = charUtf16Offsets[i]!;
        const tmLen = stickyLeadingTimeRe.exec(stripped)![0].length;
        const afterTimeRaw = rest.slice(tmLen);
        const afterTime = afterTimeRaw.replace(AFTER_TIME_SUBJ_ADV_RE, '');
        if (
          hasFollowingPredicate(afterTime) ||
          hasFollowingPredicate(afterTimeRaw) ||
          hasDirectionalActionInText(afterTimeRaw) ||
          /(?:在家|有空|休息|放假|上班|上学|上课|闭园|关门|开门|停业)/.test(afterTimeRaw)
        ) {
          flushAt(i, false);
        }
      } else if (!inComitativePrep && (seenAnyVerb || seenNonTimeContent) && NEGATOR_PREFIX_RE.test(rest)) {
        const isPostVerbalPotential = isVerbAt(i - 1) && POST_VERBAL_POTENTIAL_RE.test(rest);
        if (!isPostVerbalPotential) {
          flushAt(i, false);
        }
      } else if (
        !inComitativePrep &&
        /^[去来]/.test(rest) &&
        !isApproxNumeralLai(prevCh, rest) &&
        !'不没未别莫勿甭'.includes(prevCh) &&
        !POST_VERBAL_DIRECTIONAL_COMPLEMENT_RE.test(rest) &&
        !segHasPivotalHelper &&
        !segHasTransportManner &&
        !(!seenObjectAfterVerb && MOTION_ADJACENT_VERBS.has(prevCh)) &&
        (seenObjectAfterVerb || seenLexicalMainVerb || seenDirectionalVerb) &&
        DIRECTIONAL_ACTION_HEAD_RE.test(rest)
      ) {
        flushAt(i, false);
      } else if (
        !inComitativePrep &&
        !segNegatedDirectional &&
        MODAL_SWITCH_NON_DIR_RE.test(rest) &&
        !'不没未别莫勿甭'.includes(prevCh) &&
        (seenObjectAfterVerb || seenLexicalMainVerb || seenDirectionalVerb)
      ) {
        const modalMatch = MODAL_SWITCH_NON_DIR_RE.exec(rest)!;
        const afterModal = rest.slice(modalMatch[0].length);
        if (hasFollowingPredicate(afterModal)) {
          flushAt(i, false);
        }
      } else if (
        !inComitativePrep &&
        !timeMask[i] &&
        isVerbAt(i) &&
        !segNegatedDirectional &&
        seenLexicalMainVerb &&
        seenObjectAfterVerb
      ) {
        flushAt(i, false);
      }
    }

    if (NEGATOR_PREFIX_RE.test(rest) && !(i === segStart && LEADING_CONJ_BUGUO_RE.test(rest))) {
      seenNegInSeg = true;
    }
    if (!timeMask[i] && !NEGATOR_PREFIX_RE.test(ch) && !/^[，,。.！!？?、；;：:\s]$/.test(ch)) {
      if (!PREDICATE_STOP_CHARS.has(ch) || '在有没是从离'.includes(ch)) {
        seenNonTimeContent = true;
      }
    }
    if (!timeMask[i] && isVerbAt(i)) {
      const isRedupVerb = seenAnyVerb && i > segStart && ch === prevCh;
      if (!seenObjectAfterVerb && !inComitativePrep && PIVOTAL_OR_ACCOMP_HELPERS.has(ch)) {
        segHasPivotalHelper = true;
      }
      if (!seenObjectAfterVerb && TRANSPORT_MANNER_VERBS.has(ch)) {
        segHasTransportManner = true;
      }
      seenAnyVerb = true;
      if (!PRE_VERB_HELPERS.has(ch)) {
        seenLexicalMainVerb = true;
      }
      seenObjectAfterVerb = isRedupVerb;
    } else if (!timeMask[i] && !nounCompoundMask[i] && isPurposeVpHead(rest)) {
      seenAnyVerb = true;
      seenLexicalMainVerb = true;
      seenObjectAfterVerb = false;
    } else if (
      !timeMask[i] &&
      (ch === '去' || (ch === '来' && !isApproxNumeralLai(prevCh, rest))) &&
      !POST_VERBAL_DIRECTIONAL_COMPLEMENT_RE.test(rest) &&
      DIRECTIONAL_ACTION_HEAD_RE.test(rest)
    ) {
      if (seenNegInSeg && !seenLexicalMainVerb) {
        segNegatedDirectional = true;
      }
      seenAnyVerb = true;
      seenDirectionalVerb = true;
      seenObjectAfterVerb = false;
    } else if (seenAnyVerb && !timeMask[i] && !PREDICATE_STOP_CHARS.has(ch)) {
      seenObjectAfterVerb = true;
    }
  }
  const rawTail = chars.slice(segStart).join('').trim();
  const tail = carrySharedNeg && rawTail && countClauseNegations(rawTail) === 0 ? `不${rawTail}` : rawTail;
  if (tail) segments.push(tail);
  return segments;
}

function extractExact2CharNounTokens(withoutTimeAndAux: string): string[] {
  const withoutQuantAdv = withoutTimeAndAux.replace(ANAPHORIC_QUANTIFIER_OR_ADVERB_RE, ' ');
  const nounMask = buildPureNounMask(withoutQuantAdv);
  const out: string[] = [];
  let buf = '';
  const flushBuf = (): void => {
    if ([...buf].length === 2 && !out.includes(buf)) out.push(buf);
    buf = '';
  };
  const chars = [...withoutQuantAdv];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (ch === ' ' || PREDICATE_STOP_CHARS.has(ch) || (!nounMask[i] && ACTION_VERB_SET.has(ch))) {
      flushBuf();
    } else {
      buf += ch;
    }
  }
  flushBuf();
  return out;
}

export function splitPredicateSpans(rawClause: string): PredicateSpan[] {
  const projectedClause = stripEmbeddedComitativeRelClauses(rawClause);
  const stripped = stripHarmlessNegationKeepPauseComma(projectedClause);
  if (!stripped) return [];
  const parts = tokenizePredicateSegments(stripped);
  const spans: PredicateSpan[] = [];
  let carryTimePrefix = '';
  for (const rawPart of parts) {
    const cleanRaw = cleanPunct(rawPart);
    if (!cleanRaw) continue;
    const part = carryTimePrefix ? `${carryTimePrefix}${cleanRaw}` : cleanRaw;
    const negated = countClauseNegations(part) > 0;
    const withoutTimeAndAux = part.replace(PROMISE_TIME_RE, '').replace(PREDICATE_AUX_STRIP_RE, '');
    const verbs = extractActionVerbsFromText(withoutTimeAndAux);
    const maskedForNoun = withoutTimeAndAux;
    const nounMask = buildPureNounMask(maskedForNoun);
    const nonVerbCore = [...maskedForNoun].filter((ch, idx) => {
      if (PREDICATE_STOP_CHARS.has(ch)) return false;
      if (nounMask[idx]) return true;
      if (ACTION_VERB_SET.has(ch)) return false;
      return true;
    });
    const exact2Tokens = extractExact2CharNounTokens(withoutTimeAndAux);
    if (verbs.length > 0 || nonVerbCore.length > 0 || negated || /[去来到]/.test(withoutTimeAndAux)) {
      spans.push({ clean: part, negated, verbs, nonVerbCore, exact2Tokens });
      carryTimePrefix = '';
    } else {
      const timeToks = cleanRaw.match(STRUCTURED_TIME_TOKEN_RE) ?? [];
      if (timeToks.length > 0) carryTimePrefix = timeToks.join('');
    }
  }
  return spans;
}

/**
 * P1-01 / P1-02 Round-10: 谓词级动作-宾语-否定作用对象联合对齐校验：
 * 1) 将「不讲故事只唱歌」「不讲故事要唱歌」「不滑冰要游泳」「写作业读童话故事」切分为独立原子谓词；
 * 2) 含明确动作动词的目标谓词（exp.verbs.length > 0）必须在【单个原子候选谓词】内同时满足极性一致 + 动作词 100% 命中 + 宾语命中，
 *    严禁跨独立动作分句借用宾语（彻底拦截「明天写作业，读童话故事」拼凑出「明天写童话故事」）！
 */
function effectivePredicateVerbs(span: PredicateSpan): string[] {
  const out = [...span.verbs];
  if (span.clean.includes('去') && !out.includes('去')) out.push('去');
  if (span.clean.includes('来') && !out.includes('来')) out.push('来');
  return out;
}

function requiredExpVerbsForReversal(exp: PredicateSpan): string[] {
  // P1-01-B Round-15: 当承诺含实义核心动词（如「明天不去滑冰」verbs=['滑']）时，前置「去/来」仅作趋向助词，
  // 后续改口「明天还是要滑冰」（省去「去」）只需命中实义核心动词 ['滑']；仅当无实义动词（如「明天不去公园」）时才要求命中方向动词 ['去']！
  return exp.verbs.length > 0 ? exp.verbs : effectivePredicateVerbs(exp);
}

const LEXICAL_WAI_PLACE_RE = /^(?:野外|户外|郊外|国外|海外|城外|关外|塞外)$/;
const EXTERNAL_SPATIAL_RELATOR_RE =
  /^(.+?)(外边|外面|外头|旁边|附近|对面|对过|隔壁|周边|周围|四周|背后|后面|后边|后头|门口|大门|正门|东门|西门|南门|北门|侧门|后门|外|旁)(?:的)?(.*)$/;
const INTERNAL_PART_HEAD_RE = /^(?:里面|里边|里头|里|内部|内|中心|中央|角落)$/;
const INTERNAL_PART_SUFFIX_RE = /(?:的)?(?:里面|里边|里头|里|内部|内|中心|中央|角落)$/;
const DEST_PRE_STRIP_NOISE_RE =
  /[了着过呢呀啊吧哦嘛啦哈不没未别莫勿甭只改换都也还又就才要会能想可以行个一件事次点儿、\s]/g;
const RESULTATIVE_VERB_BEFORE_DAO_SET = new Set([
  ...'收看听找买拿捡碰遇想梦学做得感迟报周提说讲读写猜查搜抓捉拍借换帮救接等达不没未',
]);

function extractHeadDestinationText(rawDestSlice: string): string {
  let s = rawDestSlice
    .replace(ANAPHORIC_QUANTIFIER_OR_ADVERB_RE, '')
    .replace(DEST_PRE_STRIP_NOISE_RE, '')
    .trim();
  if (!s) return '';
  if (!LEXICAL_WAI_PLACE_RE.test(s)) {
    const extMatch = EXTERNAL_SPATIAL_RELATOR_RE.exec(s);
    if (extMatch) {
      const landmark = [...(extMatch[1] ?? '')].filter((ch) => !PREDICATE_STOP_CHARS.has(ch)).join('');
      const rel = extMatch[2] ?? '';
      const headAfterRel = (extMatch[3] ?? '').trim();
      if (!headAfterRel) {
        // 「公园外 / 公园旁边 / 公园门口」指向外部/边界方位而非进入该地点本体
        return `~ext:${landmark}:${rel}`;
      }
      // 「公园旁边的学校 / 公园外的书店」中心目的地是右侧名词「学校 / 书店」而非修饰语「公园」
      s = headAfterRel;
    }
  }
  const deIdx = s.lastIndexOf('的');
  if (deIdx >= 0) {
    const afterDe = s.slice(deIdx + 1).trim();
    if (afterDe && !INTERNAL_PART_HEAD_RE.test(afterDe)) {
      s = afterDe;
    }
  }
  const strippedInternal = s.replace(INTERNAL_PART_SUFFIX_RE, '');
  if (strippedInternal) s = strippedInternal;
  return [...s].filter((ch) => !PREDICATE_STOP_CHARS.has(ch)).join('');
}

function destHeadsMatch(expHead: string, candHead: string): boolean {
  if (!expHead || !candHead) return false;
  if (expHead.startsWith('~ext:') || candHead.startsWith('~ext:')) {
    return expHead === candHead;
  }
  if (candHead === expHead) return true;
  // 中文处所名词短语严格中心语在右（Head-Final）：「森林公园 / 人民公园」以「公园」为中心语结尾，
  // 而「公立幼儿园」「办公园区」「公园摄影展」绝不以「公园」结尾（同时拦截跨词假后缀「办公园」）。
  if (!candHead.endsWith(expHead)) return false;
  if (expHead === '公园' && candHead.endsWith('办公园')) return false;
  return true;
}

function buildPlaceProtectMask(text: string): boolean[] {
  const mask = buildPureNounMask(text);
  const re = new RegExp(PLACE_COMPOUND_PROTECT_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const startCp = [...text.slice(0, m.index)].length;
    const lenCp = [...m[0]].length;
    for (let k = 0; k < lenCp && startCp + k < mask.length; k += 1) {
      mask[startCp + k] = true;
    }
  }
  return mask;
}

function findPurposeVerbCutIdx(textAfterDir: string, stopAtTrailingDir = false): number {
  const mask = buildPlaceProtectMask(textAfterDir);
  const chars = [...textAfterDir];
  for (let k = 0; k < chars.length; k += 1) {
    const ch = chars[k]!;
    const restAtK = chars.slice(k).join('');
    if (stopAtTrailingDir && (ch === '去' || (ch === '来' && !isApproxNumeralLai(k > 0 ? chars[k - 1]! : '', restAtK)))) {
      return k;
    }
    if (!mask[k] && (ACTION_VERB_SET.has(ch) || PURPOSE_AFTER_PLACE_CHAR_SET.has(ch))) {
      return k;
    }
    if (!mask[k] && isPurposeVpHead(restAtK)) {
      return k;
    }
    // 目的地名词后紧跟伴随介词短语+目的动作（如「去公园和妈妈走两圈」「去公园跟爸爸散散步」）或状语+目的动作（如「去公园一起走两圈」），在此处截断目的地槽位！
    if (k > 0 && !mask[k]) {
      if (matchComitativePrepPrefix(restAtK, false)) {
        return k;
      }
      if (IMMEDIATE_VP_ADVERB_PREFIX_RE.test(restAtK) && isImmediateCoreVerbHead(restAtK)) {
        return k;
      }
    }
  }
  return chars.length;
}

function findStandaloneDirectionalDaoIdx(text: string): number {
  const chars = [...text];
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] !== '到') continue;
    const prev = i > 0 ? chars[i - 1]! : '';
    if (prev && (RESULTATIVE_VERB_BEFORE_DAO_SET.has(prev) || ACTION_VERB_SET.has(prev))) {
      continue;
    }
    return i;
  }
  return -1;
}

type DirectionalDestInfo = {
  dirVerb: '去' | '来' | null;
  hasDaoDest: boolean;
  isLocativeAnaphora: boolean;
  isBareOmittedDest: boolean;
  destHead: string;
};

function dirDestVerbCompatible(expDest: DirectionalDestInfo, candDest: DirectionalDestInfo): boolean {
  if (expDest.dirVerb !== null && candDest.dirVerb === expDest.dirVerb) return true;
  if (expDest.dirVerb === '去' && candDest.hasDaoDest) return true;
  if (expDest.hasDaoDest && (candDest.dirVerb === '去' || candDest.hasDaoDest)) return true;
  return false;
}

function extractDirectionalDestInfo(spanClean: string): DirectionalDestInfo {
  const withoutTimeAndAux = spanClean.replace(PROMISE_TIME_RE, '').replace(PREDICATE_AUX_STRIP_RE, '');
  const strippedCompl = withoutTimeAndAux
    .replace(/[上下进出回过起开][来去]/g, '〇〇')
    .replace(APPROX_POST_NUM_LAI_GLOBAL_RE, '〇');
  const strippedChars = [...strippedCompl];
  const rawChars = [...withoutTimeAndAux];
  const goCpIdx = strippedChars.indexOf('去');
  const comeCpIdx = strippedChars.indexOf('来');
  const dirCpIdx = goCpIdx >= 0 && comeCpIdx >= 0 ? Math.min(goCpIdx, comeCpIdx) : Math.max(goCpIdx, comeCpIdx);
  const daoCpIdx = findStandaloneDirectionalDaoIdx(strippedCompl);

  // 「到公园玩 / 到公园去 / 到那里去」：独立方向介词/动词「到」位于最前时，目的地槽位紧跟在「到」之后（在尾随「去/来」或目的动词之前）！
  if (daoCpIdx >= 0 && (dirCpIdx < 0 || daoCpIdx < dirCpIdx)) {
    const afterDao = rawChars.slice(daoCpIdx + 1).join('');
    const isAnaphora = LOCATIVE_ANAPHORA_PREFIX_RE.test(afterDao);
    const cutDao = findPurposeVerbCutIdx(afterDao, true);
    const daoDestHead = isAnaphora ? '' : extractHeadDestinationText([...afterDao].slice(0, cutDao).join(''));
    const trailingDir: '去' | '来' | null =
      dirCpIdx > daoCpIdx ? (strippedChars[dirCpIdx] === '来' ? '来' : '去') : null;
    return {
      dirVerb: trailingDir,
      hasDaoDest: Boolean(daoDestHead) || isAnaphora,
      isLocativeAnaphora: isAnaphora,
      isBareOmittedDest: false,
      destHead: daoDestHead,
    };
  }

  if (dirCpIdx < 0) {
    return {
      dirVerb: null,
      hasDaoDest: false,
      isLocativeAnaphora: false,
      isBareOmittedDest: false,
      destHead: '',
    };
  }

  const dirVerb: '去' | '来' = strippedChars[dirCpIdx] === '来' ? '来' : '去';
  const afterDir = rawChars.slice(dirCpIdx + 1).join('');
  if (LOCATIVE_ANAPHORA_PREFIX_RE.test(afterDir)) {
    return {
      dirVerb,
      hasDaoDest: false,
      isLocativeAnaphora: true,
      isBareOmittedDest: false,
      destHead: '',
    };
  }
  const cutAtVerb = findPurposeVerbCutIdx(afterDir, false);
  const destSlice = [...afterDir].slice(0, cutAtVerb).join('');
  const destHead = extractHeadDestinationText(destSlice);
  const hasPurposeVerb = cutAtVerb < [...afterDir].length;
  const isBareOmittedDest = !destHead && !hasPurposeVerb;
  return {
    dirVerb,
    hasDaoDest: false,
    isLocativeAnaphora: false,
    isBareOmittedDest,
    destHead,
  };
}

function extractLocativeZaiHead(spanClean: string): { isLocativeAnaphora: boolean; locHead: string } {
  const withoutTimeAndAux = spanClean
    .replace(PROMISE_TIME_RE, '')
    .replace(PREDICATE_AUX_STRIP_RE, '')
    .replace(/正在/g, '〇〇');
  const zaiIdx = [...withoutTimeAndAux].indexOf('在');
  if (zaiIdx < 0) return { isLocativeAnaphora: false, locHead: '' };
  const afterZai = [...withoutTimeAndAux].slice(zaiIdx + 1).join('');
  if (LOCATIVE_ANAPHORA_PREFIX_RE.test(afterZai)) {
    return { isLocativeAnaphora: true, locHead: '' };
  }
  const cutIdx = findPurposeVerbCutIdx(afterZai, true);
  const locSlice = [...afterZai].slice(0, cutIdx).join('');
  return { isLocativeAnaphora: false, locHead: extractHeadDestinationText(locSlice) };
}

function spansReferToSameReversedAction(exp: PredicateSpan, other: PredicateSpan): boolean {
  const expDest = extractDirectionalDestInfo(exp.clean);
  const otherDest = extractDirectionalDestInfo(other.clean);
  const expLoc = extractLocativeZaiHead(exp.clean);
  const otherLoc = extractLocativeZaiHead(other.clean);
  const expPlaceHead = expDest.destHead || expLoc.locHead;
  const otherPlaceHead = otherDest.destHead || otherLoc.locHead;

  // P1-01-B Round-16..19: 当原承诺为纯方向目的地承诺（如「明天不去公园」exp.verbs=[]，destHead='公园'）时，
  // 将后续改口中的「目的地槽位」与「目的动作宾语（如踢球/滑冰/玩滑梯/等妈妈）」严格解耦，并支持「去 ↔ 到」方向等价与中心语在右匹配：
  if (exp.verbs.length === 0 && (expDest.dirVerb !== null || expDest.hasDaoDest) && expDest.destHead) {
    if (!dirDestVerbCompatible(expDest, otherDest)) return false;
    if (otherDest.isLocativeAnaphora || otherDest.isBareOmittedDest) return true;
    return destHeadsMatch(expDest.destHead, otherDest.destHead);
  }

  // 若原承诺含明确动作+明确地点（如「明天不去公园玩」），且后续改口亦显式指明了非指代地点（如「去公园对面的学校玩」），地点中心语不匹配则严格判异！
  if (
    expPlaceHead &&
    otherPlaceHead &&
    !otherDest.isLocativeAnaphora &&
    !otherLoc.isLocativeAnaphora &&
    !destHeadsMatch(expPlaceHead, otherPlaceHead)
  ) {
    return false;
  }

  const expNounCore = extractAnaphoricNounCore(exp.clean);
  const otherNounCore = extractAnaphoricNounCore(other.clean);
  const otherCleanNoDe = other.clean.replace(/的/g, '');
  const expReqVerbs = requiredExpVerbsForReversal(exp);
  const otherProvVerbs = effectivePredicateVerbs(other);
  const sameVerb = expReqVerbs.length > 0 && expReqVerbs.every((v) => otherProvVerbs.includes(v));
  const exact2Matched = exp.exact2Tokens.every((tok) => otherCleanNoDe.includes(tok));
  const sameObj = expNounCore.length > 0 && exact2Matched && expNounCore.every((ch) => otherNounCore.includes(ch));
  const hasExplicitAnaphora = EXPLICIT_ANAPHORA_PRONOUN_RE.test(other.clean);
  const omittedObjForSameAction =
    hasExplicitAnaphora || (otherNounCore.length === 0 && (exp.verbs.length > 0 || other.verbs.length === 0));
  if (sameVerb && (expNounCore.length === 0 || omittedObjForSameAction || sameObj)) return true;
  if (
    (expDest.dirVerb !== null || expDest.hasDaoDest) &&
    dirDestVerbCompatible(expDest, otherDest) &&
    Boolean(expDest.destHead) &&
    (otherDest.isLocativeAnaphora || destHeadsMatch(expDest.destHead, otherDest.destHead))
  ) {
    return true;
  }
  if (expReqVerbs.length === 0 && otherProvVerbs.length === 0 && sameObj) return true;
  return false;
}

export function scopeMatchesExpectedPredicates(
  candidateScope: string,
  expectedContent: string,
  opts?: {
    strictObject100?: boolean;
    allowMergedNonActionAffirmative?: string;
    inheritedTimeScope?: ParsedTimeScope | null;
    expectedTimeScope?: ParsedTimeScope | null;
    requireDayAnchor?: boolean;
    requireWeekAnchor?: boolean;
    requirePeriodAnchor?: boolean;
    requireSessionAnchor?: boolean;
  },
): boolean {
  const strictObj = opts?.strictObject100 ?? true;
  const expSpans = splitPredicateSpans(expectedContent).filter((s) => s.verbs.length > 0 || s.nonVerbCore.length > 0);
  const candSpans = splitPredicateSpans(candidateScope);
  if (!candSpans.length) return false;
  if (!expSpans.length) {
    return (
      countClauseNegations(candidateScope) === countClauseNegations(expectedContent) &&
      cleanPunct(candidateScope).includes(cleanPunct(expectedContent))
    );
  }

  // P1-02 Round-18: 按候选谓词在句内出现的真实先后顺序逐段推进时间作用域（例如「明天在家后天去公园接着滑冰」中第 3 段继承「后天」而非被首段「明天」污染）
  const candSpanTimes: ParsedTimeScope[] = [];
  let runningCandTime: ParsedTimeScope | null = opts?.inheritedTimeScope ?? null;
  for (const cs of candSpans) {
    const own = parseClauseTimeScope(cs.clean);
    const eff = mergeSentenceTimeScope(runningCandTime, own);
    if (!isTimeScopeEmpty(own)) {
      runningCandTime = eff;
    }
    candSpanTimes.push(eff);
  }

  // 同分句内双向极性冲突拦截：候选分句中若存在时间兼容且相反极性的谓词直接作用于同一动作+宾语（含省略重复宾语的副词/指代改口），立即判负
  for (const exp of expSpans) {
    const expTime = opts?.expectedTimeScope ?? parseClauseTimeScope(exp.clean);
    const contradicted = candSpans.some((cs, idx) => {
      if (cs.negated === exp.negated) return false;
      const csTime = candSpanTimes[idx]!;
      if (areTimeScopesDisjoint(expTime, csTime)) return false;
      return spansReferToSameReversedAction(exp, cs);
    });
    if (contradicted) return false;
  }

  const spanMatches = (exp: PredicateSpan, cs: PredicateSpan, csTime: ParsedTimeScope): boolean => {
    if (cs.negated !== exp.negated) return false;
    const expTime = opts?.expectedTimeScope ?? parseClauseTimeScope(exp.clean);
    if (areTimeScopesDisjoint(expTime, csTime)) return false;
    if (opts?.requireDayAnchor && csTime.days.size === 0) return false;
    if (
      [...expTime.periods].some((p) => p.startsWith('clk:')) &&
      ![...csTime.periods].some((p) => p.startsWith('clk:'))
    ) {
      return false;
    }
    if (opts?.requireWeekAnchor && csTime.weeks.size === 0 && csTime.days.size === 0) return false;
    if (opts?.requirePeriodAnchor) {
      if (csTime.periods.size === 0) return false;
      const expSubs = [...expTime.periods].filter((p) => !p.startsWith('clk:'));
      if (expSubs.length > 0) {
        const csSubs = [...csTime.periods].filter((p) => !p.startsWith('clk:'));
        const csClks = [...csTime.periods].filter((p) => p.startsWith('clk:'));
        const hasSubBacking = expSubs.some(
          (sub) => csSubs.includes(sub) || csClks.some((clk) => clockUnambiguouslyImpliesSubPeriod(clk, sub)),
        );
        if (!hasSubBacking) return false;
      }
    }
    if (opts?.requireSessionAnchor && csTime.sessions.size === 0) return false;
    // P1-02 Round-13..19: 动作动词必须严格匹配掩码后的 cs.verbs；且无论 exp 是否附带目的动词（如「去公园」或「去公园玩 / 在公园玩」），
    // 只要 exp 含有明确方向或处所中心语（destHead / locHead），候选 cs 亦必须在方向/处所槽位命中同一中心语（彻底阻断「去公园对面的学校玩」借修饰语「公园」匹配「去公园玩」）！
    if (exp.verbs.length > 0 && !exp.verbs.every((v) => cs.verbs.includes(v))) return false;
    const expDest = extractDirectionalDestInfo(exp.clean);
    const expLoc = extractLocativeZaiHead(exp.clean);
    if (expDest.dirVerb !== null || expDest.hasDaoDest) {
      const csDest = extractDirectionalDestInfo(cs.clean);
      const csLoc = extractLocativeZaiHead(cs.clean);
      const csHasExplicitDir = csDest.dirVerb !== null || csDest.hasDaoDest;
      if (exp.verbs.length === 0) {
        if (!dirDestVerbCompatible(expDest, csDest)) return false;
        if (expDest.destHead && !destHeadsMatch(expDest.destHead, csDest.destHead)) {
          return false;
        }
      } else if (expDest.destHead) {
        if (csHasExplicitDir) {
          // 候选句自身含明确方向目的地（如「去学校玩」）时，必须直接与 expDest 匹配，绝不允许被前置集合点「在公园集合」的 locOk 越权覆盖！
          if (!dirDestVerbCompatible(expDest, csDest) || !destHeadsMatch(expDest.destHead, csDest.destHead)) {
            return false;
          }
        } else {
          const locOk = Boolean(csLoc.locHead) && destHeadsMatch(expDest.destHead, csLoc.locHead);
          if (!locOk) return false;
        }
      }
    } else if (expLoc.locHead) {
      const csDest = extractDirectionalDestInfo(cs.clean);
      const csLoc = extractLocativeZaiHead(cs.clean);
      if (csLoc.locHead) {
        if (!destHeadsMatch(expLoc.locHead, csLoc.locHead)) return false;
        if (csDest.destHead && !destHeadsMatch(expLoc.locHead, csDest.destHead)) return false;
      } else if (!csDest.destHead || !destHeadsMatch(expLoc.locHead, csDest.destHead)) {
        return false;
      }
    }
    if (exp.nonVerbCore.length === 0) return exp.verbs.length > 0;
    if (strictObj || exp.nonVerbCore.length <= 3) {
      const csCleanNoDe = cs.clean.replace(/的/g, '');
      if (exp.exact2Tokens.length > 0 && !exp.exact2Tokens.every((tok) => csCleanNoDe.includes(tok))) {
        return false;
      }
      return exp.nonVerbCore.every((ch) => cs.nonVerbCore.includes(ch));
    }
    const hits = exp.nonVerbCore.filter((ch) => cs.nonVerbCore.includes(ch)).length;
    return hits >= 2 && hits / exp.nonVerbCore.length >= 0.6;
  };

  return expSpans.every((exp) => {
    if (candSpans.some((cs, idx) => spanMatches(exp, cs, candSpanTimes[idx]!))) return true;
    // 仅允许无动作动词的纯状态/喜好正向叙述（如「去了海洋馆，最喜欢白鲸」）跨无动作分句合并；凡带具体动作动词（如「写」）一律禁止跨谓词借宾语！
    if (!exp.negated && exp.verbs.length === 0 && opts?.allowMergedNonActionAffirmative) {
      const mergedParts = splitPredicateSpans(opts.allowMergedNonActionAffirmative);
      const mergedSpan: PredicateSpan = {
        clean: opts.allowMergedNonActionAffirmative,
        negated: false,
        verbs: [],
        nonVerbCore: mergedParts.flatMap((s) => s.nonVerbCore),
        exact2Tokens: mergedParts.flatMap((s) => s.exact2Tokens),
      };
      const mergedTime = mergeSentenceTimeScope(
        opts?.inheritedTimeScope ?? null,
        parseClauseTimeScope(opts.allowMergedNonActionAffirmative),
      );
      return spanMatches(exp, mergedSpan, mergedTime);
    }
    return false;
  });
}

/**
 * P1-01-B / P1-02 Round-10: 后续分句/后续句子双向极性改口与撤销否决门禁：
 * 1) 后续紧跟「还是算了吧」「取消」「骗你的」或转折否定「不过明天没空」→ 否决；
 * 2) 双向极性改口：无论是「先正向承诺再否定改口（明天讲故事。不对，明天不讲了）」还是「先负向承诺再正向改口（明天不唱歌。不对，明天还是唱歌）」，
 *    只要后续谓词对同一动作/宾语出现相反极性（`ls.negated !== exp.negated`），一律否决！
 */
function extractAnaphoricNounCore(spanClean: string): string[] {
  const withoutQuantAndAdv = spanClean
    .replace(PROMISE_TIME_RE, '')
    .replace(PREDICATE_AUX_STRIP_RE, '')
    .replace(ANAPHORIC_QUANTIFIER_OR_ADVERB_RE, '');
  const nounMask = buildPureNounMask(withoutQuantAndAdv);
  return [...withoutQuantAndAdv].filter(
    (ch, idx) => !PREDICATE_STOP_CHARS.has(ch) && (nounMask[idx] || !ACTION_VERB_SET.has(ch)),
  );
}

export function isTimeScopeEmpty(s: ParsedTimeScope): boolean {
  return s.days.size === 0 && s.weeks.size === 0 && s.periods.size === 0 && s.sessions.size === 0;
}

export function mergeSentenceTimeScope(running: ParsedTimeScope | null, own: ParsedTimeScope): ParsedTimeScope {
  if (!running || isTimeScopeEmpty(running)) return own;
  if (isTimeScopeEmpty(own)) return running;
  // P1-02-B Round-20: 任何新宏观时间锚点（日期 days / 周月年 weeks / 会话相对时间 sessions）一旦出现，
  // 整体替换前序宏观时间状态（彻底阻断「明天在家，下周，去公园」同时残留 d:+1 与 w:next）；仅纯子时段（如「晚上」）继承前序日期！
  const hasMacroOwn = own.days.size > 0 || own.weeks.size > 0 || own.sessions.size > 0;
  if (hasMacroOwn) {
    return {
      days: new Set(own.days),
      weeks: new Set(own.weeks),
      periods: new Set(own.periods),
      sessions: new Set(own.sessions),
    };
  }
  return {
    days: new Set(running.days),
    weeks: new Set(running.weeks),
    periods: own.periods.size > 0 ? new Set(own.periods) : new Set(running.periods),
    sessions: new Set(running.sessions),
  };
}

export function hasTrailingCancellationOrContradiction(
  trailingClauses: string[],
  expectedContent: string,
  expectedDueText = '',
): boolean {
  if (!trailingClauses.length) return false;
  const expSpans = splitPredicateSpans(expectedContent).filter((s) => s.verbs.length > 0 || s.nonVerbCore.length > 0);
  const expTimeScope = unionCompatibleTimeScopes(
    parseClauseTimeScope(expectedContent),
    parsePromiseDueTimeScope(stripEdgeSentencePunct(expectedDueText)),
  );
  let carryBareTimeLeadScope: ParsedTimeScope | null = null;

  for (const unitRaw of trailingClauses) {
    const commaSubs = collapseNominalHuaTopicCommas(unitRaw)
      .split(/[，,；;：:]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!commaSubs.length) continue;

    let runningScope: ParsedTimeScope | null = carryBareTimeLeadScope;
    carryBareTimeLeadScope = null;

    for (let idx = 0; idx < commaSubs.length; idx += 1) {
      const raw = commaSubs[idx]!;
      const cleaned = cleanPunct(raw);
      if (!cleaned) continue;
      if (UNIVERSAL_RETRACTION_VETO_RE.test(cleaned)) return true;

      const priorRunningScope = runningScope;
      const ownTimeScope = parseClauseTimeScope(raw);
      const effectiveClauseTime = mergeSentenceTimeScope(priorRunningScope, ownTimeScope);

      // 若调用方传入了已按逗号预切分的纯时间头分句（如 ["后天晚上", "我再唱歌"]），将纯时间头传递至下一相邻分句
      if (
        commaSubs.length === 1 &&
        !isTimeScopeEmpty(ownTimeScope) &&
        isPurePromiseOrTimeLeadClause(raw)
      ) {
        carryBareTimeLeadScope = effectiveClauseTime;
      }

      const laterSpans = splitPredicateSpans(raw);
      let spanRunning: ParsedTimeScope | null = priorRunningScope;
      let sawSpanOwnTime = false;
      const laterSpanTimes: ParsedTimeScope[] = [];
      for (const ls of laterSpans) {
        const spOwn = parseClauseTimeScope(ls.clean);
        const spEff = mergeSentenceTimeScope(spanRunning, spOwn);
        if (!isTimeScopeEmpty(spOwn)) {
          spanRunning = spEff;
          sawSpanOwnTime = true;
        }
        laterSpanTimes.push(spEff);
      }
      if (!isTimeScopeEmpty(ownTimeScope)) {
        runningScope = sawSpanOwnTime && spanRunning ? spanRunning : effectiveClauseTime;
      }

      const anySpanTimeCompat =
        laterSpanTimes.length > 0
          ? laterSpanTimes.some((st) => !areTimeScopesDisjoint(expTimeScope, st))
          : !areTimeScopesDisjoint(expTimeScope, effectiveClauseTime);
      if (!anySpanTimeCompat) continue;

      const harmlessStripped = stripHarmlessNegation(stripEmbeddedComitativeRelClauses(raw));
      if (expSpans.some((e) => !e.negated) && ADVERSATIVE_NEG_VETO_RE.test(harmlessStripped)) return true;
      for (let sIdx = 0; sIdx < laterSpans.length; sIdx += 1) {
        const ls = laterSpans[sIdx]!;
        const spanEffectiveTime = laterSpanTimes[sIdx]!;
        if (areTimeScopesDisjoint(expTimeScope, spanEffectiveTime)) continue;
        for (const exp of expSpans) {
          if (ls.negated === exp.negated) continue;
          if (spansReferToSameReversedAction(exp, ls)) return true;
        }
      }
    }
  }
  return false;
}

export function hasDisqualifyingNegation(scope: string, expectedContent: string): boolean {
  const cleanScope = cleanPunct(scope);
  if (!cleanScope) return true;
  if (countClauseNegations(scope) !== countClauseNegations(expectedContent)) return true;
  return !scopeMatchesExpectedPredicates(scope, expectedContent, { strictObject100: false });
}

type ScopedClauseCandidate = {
  text: string;
  startSubIdx: number;
  endSubIdx: number;
};

function buildClauseScopesWithIndex(subClauses: string[]): ScopedClauseCandidate[] {
  const scopes: ScopedClauseCandidate[] = [];
  for (let i = 0; i < subClauses.length; i += 1) {
    scopes.push({ text: subClauses[i]!, startSubIdx: i, endSubIdx: i });
    if (isPurePromiseOrTimeLeadClause(subClauses[i]!)) {
      const leadChain: string[] = [subClauses[i]!];
      let j = i + 1;
      while (j < subClauses.length && isPurePromiseOrTimeLeadClause(subClauses[j]!)) {
        leadChain.push(subClauses[j]!);
        j += 1;
      }
      if (j < subClauses.length) {
        scopes.push({ text: `${leadChain.join('，')}，${subClauses[j]!}`, startSubIdx: i, endSubIdx: j });
      }
    }
  }
  return scopes;
}

function buildSubClausePriorTimes(subClauses: string[]): Array<ParsedTimeScope | null> {
  const priors: Array<ParsedTimeScope | null> = [];
  let running: ParsedTimeScope | null = null;
  for (let i = 0; i < subClauses.length; i += 1) {
    priors.push(running);
    const subSpans = splitPredicateSpans(subClauses[i]!);
    let spanRun: ParsedTimeScope | null = running;
    let sawSpanOwnTime = false;
    for (const sp of subSpans) {
      const spOwn = parseClauseTimeScope(sp.clean);
      const spEff = mergeSentenceTimeScope(spanRun, spOwn);
      if (!isTimeScopeEmpty(spOwn)) {
        spanRun = spEff;
        sawSpanOwnTime = true;
      }
    }
    const own = parseClauseTimeScope(subClauses[i]!);
    if (!isTimeScopeEmpty(own)) {
      running = sawSpanOwnTime && spanRun ? spanRun : mergeSentenceTimeScope(running, own);
    }
  }
  return priors;
}

function unionCompatibleTimeScopes(a: ParsedTimeScope, b: ParsedTimeScope): ParsedTimeScope {
  return {
    days: new Set([...a.days, ...b.days]),
    weeks: new Set([...a.weeks, ...b.weeks]),
    periods: new Set([...a.periods, ...b.periods]),
    sessions: new Set([...a.sessions, ...b.sessions]),
  };
}

const UNSIGNED_REL_DUE_EXACT_RE = new RegExp(`^${REL_OFFSET_QTY_UNIT_SRC}$`);

function parsePromiseDueTimeScope(due: string): ParsedTimeScope {
  const direct = parseClauseTimeScope(due);
  if (!due || !isTimeScopeEmpty(direct)) return direct;
  if (UNSIGNED_REL_DUE_EXACT_RE.test(due)) {
    return parseClauseTimeScope(`${due}后`);
  }
  return direct;
}

const PRECEDING_DURATION_UNIT_RE = new RegExp(`(?:${REL_SINGLE_UNIT_SRC})(?:[零〇]|又)?$`);

function extractMaximalTimeSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const re = new RegExp(STRUCTURED_TIME_TOKEN_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    spans.push({ start: m.index, end: m.index + m[0]!.length });
  }
  return spans;
}

export function includesBoundedDueText(haystack: string, due: string): boolean {
  if (!due) return true;
  const startsWithNumOrQty = /^[0-9零〇一二两三四五六七八九十百千万半.个]/.test(due);
  const isUnsignedQtyDue = UNSIGNED_REL_DUE_EXACT_RE.test(due);
  const isRelDue = isUnsignedQtyDue || parseRelativeOffsetToken(due) !== null;
  const dueHasStructuredTime = !isTimeScopeEmpty(parsePromiseDueTimeScope(due));
  const timeSpans = extractMaximalTimeSpans(haystack);
  let pos = 0;
  while (pos <= haystack.length - due.length) {
    const idx = haystack.indexOf(due, pos);
    if (idx < 0) return false;
    const endIdx = idx + due.length;
    pos = idx + 1;
    if (startsWithNumOrQty && idx > 0) {
      const prevSlice = haystack.slice(0, idx);
      const prevCh = [...prevSlice].pop() ?? '';
      const afterWeekdayOrMayDay = /(?:(?:周|星期|礼拜)[一二三四五六]|五一)$/.test(prevSlice);
      if (!afterWeekdayOrMayDay && /[0-9零〇一二两三四五六七八九十百千万半点.]/.test(prevCh)) continue;
      if (isRelDue && PRECEDING_DURATION_UNIT_RE.test(prevSlice)) continue;
    }
    if (isUnsignedQtyDue) {
      const afterSlice = haystack.slice(endIdx);
      if (/^(?:半|多|(?:[零〇]|又)?[0-9零〇一二两三四五六七八九十百千万半]+(?:个?(?:小时|钟头)|刻钟|分钟?|秒钟?))/.test(afterSlice)) {
        continue;
      }
    }
    let badPartialOverlap = false;
    let touchedAnyTimeSpan = false;
    for (const sp of timeSpans) {
      if (idx < sp.end && endIdx > sp.start) {
        touchedAnyTimeSpan = true;
        if (idx <= sp.start && endIdx >= sp.end) {
          continue;
        }
        if (idx === sp.start && endIdx < sp.end) {
          const remRight = haystack.slice(endIdx, sp.end);
          if (/^(?:钟?(?:以后|之后|后|整|正)|钟)$/.test(remRight)) {
            continue;
          }
        }
        if (idx > sp.start && endIdx === sp.end) {
          const remLeft = haystack.slice(sp.start, idx);
          if (/^(?:这|这个|本)$/.test(remLeft)) {
            continue;
          }
        }
        badPartialOverlap = true;
        break;
      }
    }
    if (badPartialOverlap) continue;
    if (dueHasStructuredTime && !touchedAnyTimeSpan) continue;
    return true;
  }
  return false;
}

/**
 * 校验孩子承诺（subject='child' / source_role='user'）是否由该条用户消息完整语义支撑（P1-02 / P1-03 Round-9）：
 */
export function userPromiseSupportedByText(
  content: string,
  quote: string,
  dueText: string,
  userText: string,
): boolean {
  const text = stripControlMarkers(typeof userText === 'string' ? userText : '');
  const q = stripControlMarkers(typeof quote === 'string' ? quote : '');
  const qBody = stripEdgeSentencePunct(q);
  const c = typeof content === 'string' ? content.trim() : '';
  if (!text || !c) return false;
  if (qBody && !text.includes(q) && !text.includes(qBody)) return false;
  const due = stripEdgeSentencePunct(typeof dueText === 'string' ? dueText : '');
  if (due && !includesBoundedDueText(text, due)) return false;
  const projC = collapseNominalHuaTopicCommas(stripEmbeddedComitativeRelClauses(c));
  const projText = collapseNominalHuaTopicCommas(stripEmbeddedComitativeRelClauses(text));
  if (due && !includesBoundedDueText(projText, due)) return false;
  const contentTimeScope = parseClauseTimeScope(projC);
  const dueTimeScope = parsePromiseDueTimeScope(due);
  if (areTimeScopesDisjoint(contentTimeScope, dueTimeScope)) return false;
  const combinedExpTime = unionCompatibleTimeScopes(contentTimeScope, dueTimeScope);
  const contentTimes = projC.match(PROMISE_TIME_RE) ?? [];
  const contentVerbs = extractActionVerbsFromText(projC);
  const maskedText = maskNonVerbCompounds(projText);
  if (contentVerbs.length > 0 && !contentVerbs.every((v) => maskedText.includes(v))) return false;
  const objectChars = extractCoreObjectChars(projC);
  const withoutTime = projC.replace(PROMISE_TIME_RE, '');
  const fallbackCore = objectChars.length > 0 ? [] : extractSemanticChars(withoutTime, PROMISE_STOP_CHARS);
  const units = splitSentenceUnits(text);
  if (!units.length) return false;

  return units.some((u, uIdx) => {
    if (qBody && !u.rawText.includes(q) && !u.text.includes(qBody)) return false;
    const projUnitText = collapseNominalHuaTopicCommas(stripEmbeddedComitativeRelClauses(u.text));
    if (due && !includesBoundedDueText(projUnitText, due)) return false;
    if (!contentTimes.every((tw) => projUnitText.includes(tw))) return false;
    const maskedUnitText = maskNonVerbCompounds(projUnitText);
    if (contentVerbs.length > 0 && !contentVerbs.every((v) => maskedUnitText.includes(v))) return false;
    const normUnitForSplit = collapseNominalHuaTopicCommas(u.text);
    const normQBody = collapseNominalHuaTopicCommas(qBody);
    const subClauses = normUnitForSplit.split(/[，,；;：:]+/).map((s) => s.trim()).filter(Boolean);
    const subPriors = buildSubClausePriorTimes(subClauses);
    const scopes = buildClauseScopesWithIndex(subClauses);
    const laterUnitSentences = units.slice(uIdx + 1).map((lu) => lu.text);

    return scopes.some(({ text: sc, startSubIdx, endSubIdx }) => {
      if (normQBody) {
        const qSubParts = normQBody.split(/[，,；;：:]+/).map((s) => s.trim()).filter(Boolean);
        let qIdx = 0;
        while (qIdx + 1 < qSubParts.length && GREETING_CLAUSE_RE.test(cleanPunct(qSubParts[qIdx]!))) {
          qIdx += 1;
        }
        const qCore = qSubParts.slice(qIdx).join('，');
        if (!sc.includes(qCore) && !qCore.includes(sc)) return false;
      }
      const projSc = stripEmbeddedComitativeRelClauses(sc);
      if (due && !includesBoundedDueText(projSc, due)) return false;
      if (!contentTimes.every((tw) => projSc.includes(tw))) return false;
      const maskedSc = maskNonVerbCompounds(projSc);
      if (contentVerbs.length > 0 && !contentVerbs.every((v) => maskedSc.includes(v))) return false;
      if (objectChars.length > 0 && !objectChars.every((ch) => projSc.includes(ch))) return false;
      if (fallbackCore.length > 0 && !fallbackCore.every((ch) => projScopeIncludesChar(projSc, ch))) return false;
      if (
        !scopeMatchesExpectedPredicates(projSc, projC, {
          strictObject100: true,
          inheritedTimeScope: subPriors[startSubIdx] ?? null,
          expectedTimeScope: combinedExpTime,
          requireDayAnchor: combinedExpTime.days.size > 0,
          requireWeekAnchor: combinedExpTime.weeks.size > 0,
        })
      ) {
        return false;
      }
      const sameUnitRest = subClauses.slice(endSubIdx + 1).join('，');
      const trailing = [...(sameUnitRest ? [sameUnitRest] : []), ...laterUnitSentences];
      if (hasTrailingCancellationOrContradiction(trailing, c, due)) return false;
      return true;
    });
  });
}

function projScopeIncludesChar(projSc: string, ch: string): boolean {
  return projSc.includes(ch);
}

/**
 * 校验小可承诺（source_role='assistant'）是否真正由已播文本 spokenText 完整支撑（P1-01 Round-7 闭环）：
 * 1) 统一处理 quote 末尾标点（如完整引文带句号「我答应你明天讲故事。」与不带句号均精确匹配）；
 * 2) 严格限制双分句拼接：仅允许白名单内的「纯寒暄 / 纯承诺头（如我答应你） / 纯时间头（如明天放学后）」与紧邻动作分句组合，
 *    绝不允许「故事就算了，我答应你明天讲笑话。」或「故事已经结束了，我答应你明天讲笑话。」跨普通陈述分句借词；
 * 3) 在同一候选分句作用域（scope）内同时强制校验 due_text + content 时间词 + 动作词 + 100% 核心宾语 + 非否定态，
 *    彻底拦截「我答应你今天讲故事，明天讲笑话。」与「我答应你明天不讲故事。」；
 * 4) 对被打断轮（interrupted=true 或生成全文更长）的未闭合尾句，清理控制标记后若无全文或断点后仍有实词则保守拒绝。
 */
export function assistantPromiseSupportedBySpoken(
  content: string,
  quote: string,
  dueText: string,
  spokenText: string,
  opts?: { interrupted?: boolean; generatedText?: string | null },
): boolean {
  const spoken = stripControlMarkers(typeof spokenText === 'string' ? spokenText : '');
  const q = stripControlMarkers(typeof quote === 'string' ? quote : '');
  const qBody = stripEdgeSentencePunct(q);
  const c = typeof content === 'string' ? content.trim() : '';
  if (!spoken || !q || !qBody || !c) return false;
  if (!spoken.includes(q) && !spoken.includes(qBody)) return false;
  const due = stripEdgeSentencePunct(typeof dueText === 'string' ? dueText : '');
  const projC = collapseNominalHuaTopicCommas(stripEmbeddedComitativeRelClauses(c));
  const projSpoken = collapseNominalHuaTopicCommas(stripEmbeddedComitativeRelClauses(spoken));
  if (due && !includesBoundedDueText(projSpoken, due)) return false;
  const contentTimeScope = parseClauseTimeScope(projC);
  const dueTimeScope = parsePromiseDueTimeScope(due);
  if (areTimeScopesDisjoint(contentTimeScope, dueTimeScope)) return false;
  const combinedExpTime = unionCompatibleTimeScopes(contentTimeScope, dueTimeScope);
  const contentTimes = projC.match(PROMISE_TIME_RE) ?? [];
  if (!contentTimes.every((tw) => projSpoken.includes(tw))) return false;

  const contentVerbs = extractActionVerbsFromText(projC);
  const maskedSpoken = maskNonVerbCompounds(projSpoken);
  if (contentVerbs.length > 0 && !contentVerbs.every((v) => maskedSpoken.includes(v))) return false;
  const objectChars = extractCoreObjectChars(projC);
  const withoutTime = projC.replace(PROMISE_TIME_RE, '');
  const fallbackCore = objectChars.length > 0 ? [] : extractSemanticChars(withoutTime, PROMISE_STOP_CHARS);
  const units = splitSentenceUnits(spoken);
  if (!units.length) return false;

  const genClean = stripControlMarkers(typeof opts?.generatedText === 'string' ? opts.generatedText : '');
  const hasMoreGenerated = Boolean(genClean && [...genClean].length > [...spoken].length);
  const isInterrupted = Boolean(opts?.interrupted || hasMoreGenerated);

  const scopeMatchesCore = (scope: string, priorTime: ParsedTimeScope | null): boolean => {
    const projScope = stripEmbeddedComitativeRelClauses(scope);
    if (due && !includesBoundedDueText(projScope, due)) return false;
    if (!contentTimes.every((tw) => projScope.includes(tw))) return false;
    const maskedSc = maskNonVerbCompounds(projScope);
    if (contentVerbs.length > 0 && !contentVerbs.every((v) => maskedSc.includes(v))) return false;
    if (objectChars.length > 0 && !objectChars.every((ch) => projScope.includes(ch))) return false;
    if (fallbackCore.length > 0 && !fallbackCore.every((ch) => projScope.includes(ch))) return false;
    return scopeMatchesExpectedPredicates(projScope, projC, {
      strictObject100: true,
      inheritedTimeScope: priorTime,
      expectedTimeScope: combinedExpTime,
      requireDayAnchor: combinedExpTime.days.size > 0,
      requireWeekAnchor: combinedExpTime.weeks.size > 0,
    });
  };

  const unitSupportsPromise = (
    u: { text: string; rawText: string; closed: boolean },
    uIdx: number,
    isLastUnit: boolean,
  ): boolean => {
    if (!u.rawText.includes(q) && !u.text.includes(qBody)) return false;
    const projUnitText = collapseNominalHuaTopicCommas(stripEmbeddedComitativeRelClauses(u.text));
    if (due && !includesBoundedDueText(projUnitText, due)) return false;
    if (!contentTimes.every((tw) => projUnitText.includes(tw))) return false;
    const maskedUnitText = maskNonVerbCompounds(projUnitText);
    if (contentVerbs.length > 0 && !contentVerbs.every((v) => maskedUnitText.includes(v))) return false;

    const normUnitForSplit = collapseNominalHuaTopicCommas(u.text);
    const normQBody = collapseNominalHuaTopicCommas(qBody);
    const subClauses = normUnitForSplit.split(/[，,；;：:]+/).map((s) => s.trim()).filter(Boolean);
    if (!subClauses.length) return false;
    const subPriors = buildSubClausePriorTimes(subClauses);
    const candidateScopes = buildClauseScopesWithIndex(subClauses);

    // 去除引文可能附带的前置寒暄短词（如「好呀，我答应你明天讲故事」->「我答应你明天讲故事」）
    const qSubParts = normQBody.split(/[，,；;：:]+/).map((s) => s.trim()).filter(Boolean);
    let qIdx = 0;
    while (qIdx + 1 < qSubParts.length && GREETING_CLAUSE_RE.test(cleanPunct(qSubParts[qIdx]!))) {
      qIdx += 1;
    }
    const qCore = qSubParts.slice(qIdx).join('，');
    const laterUnitSentences = units.slice(uIdx + 1).map((lu) => lu.text);

    const hasValidScope = candidateScopes.some(({ text: scope, startSubIdx, endSubIdx }) => {
      const quoteAnchored = scope.includes(qCore) || qCore.includes(scope);
      if (!quoteAnchored) return false;
      if (!scopeMatchesCore(scope, subPriors[startSubIdx] ?? null)) return false;
      const sameUnitRest = subClauses.slice(endSubIdx + 1).join('，');
      const trailing = [...(sameUnitRest ? [sameUnitRest] : []), ...laterUnitSentences];
      if (hasTrailingCancellationOrContradiction(trailing, c, due)) return false;
      return true;
    });
    if (!hasValidScope) return false;

    // 未闭合尾句保守门禁（仅针对被打断或尚有未播生成下文的轮次）：
    if (isInterrupted && isLastUnit && !u.closed) {
      if (!genClean) return false;
      const segAlignedEnd = alignSpokenToReferenceEndUtf16(spoken, genClean);
      const fullAlignIdx = segAlignedEnd >= 0 ? -1 : genClean.indexOf(spoken);
      const alignEndIdx =
        segAlignedEnd >= 0
          ? segAlignedEnd
          : fullAlignIdx >= 0
            ? fullAlignIdx + spoken.length
            : (() => {
                const uIdxInGen = genClean.lastIndexOf(u.rawText);
                if (uIdxInGen >= 0) return uIdxInGen + u.rawText.length;
                const lastClauseRaw =
                  u.rawText
                    .split(/[，,；;：:…~～—]+/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                    .pop() ?? '';
                if ([...lastClauseRaw].length >= 2) {
                  const cIdxInGen = genClean.lastIndexOf(lastClauseRaw);
                  if (cIdxInGen >= 0) return cIdxInGen + lastClauseRaw.length;
                  if (qCore && [...qCore].length >= 2 && lastClauseRaw.endsWith(qCore)) {
                    const qIdxInGen = genClean.lastIndexOf(qCore);
                    if (qIdxInGen >= 0) return qIdxInGen + qCore.length;
                  }
                }
                return -1;
              })();
      if (alignEndIdx < 0) return false;
      const tailBeforeEnd = genClean.slice(alignEndIdx).split(/[。！？!?；;~～\n]/)[0] ?? '';
      if (cleanPunct(tailBeforeEnd).length > 0) {
        return false;
      }
      if (tailBeforeEnd.trim().length > 0 && !/^[”"’'）)]+$/.test(tailBeforeEnd.trim())) {
        return false;
      }
    }
    return true;
  };

  return units.some((u, idx) => unitSupportsPromise(u, idx, idx === units.length - 1));
}

const GREETING_CLAUSE_RE =
  /^(?:好呀|好的呀|好的|好哒|好嘞|没问题|行呀|行|来啦|放心吧|包在我身上|嗯嗯|收到|当然可以|可以呀|亲爱的|小朋友|宝贝)+$/;
const ANNOUNCEMENT_CLAUSE_RE =
  /(?:这就|现在|马上|立刻|来|开始|准备|先|接着|今天|下面)?(?:我|小可)?(?:这就|现在|马上|立刻)?(?:来)?(?:给|替|陪|为|跟|和)?(?:你|小朋友|大家)?(?:讲|说|唱|猜|背|聊聊|分享|兑现|带来)/;
const ANNOUNCEMENT_CLOSING_RE =
  /(?:故事|童话|传说|笑话|儿歌|歌曲|谜语|古诗|约定|冒险)(?:啦|咯|喽|哦|吧|呀|了|呢)*$/;

function stripLeadingPreambleClauses(rawText: string): string {
  const cleaned = stripControlMarkers(rawText);
  if (!cleaned) return '';
  const rawClauses = cleaned
    .split(/[。！？!?；;\n]+/)
    .map((s) => cleanPunct(s))
    .filter(Boolean);
  let idx = 0;
  while (idx < rawClauses.length) {
    const cl = rawClauses[idx]!;
    // P1-01 Round-6: 完整预告句结构（含给你讲/带来...故事啦）优先识别为报幕，避免故事标题修饰语中的「森林里」误判为正文；
    // 叙事起手词仅锚定分句句首（^从前/^有一天/^很久以前...）。
    const isExplicitAnnouncement =
      ANNOUNCEMENT_CLAUSE_RE.test(cl) && (ANNOUNCEMENT_CLOSING_RE.test(cl) || [...cl].length <= 36);
    const isNarrativeOpening = /^(?:从前|有一天|在很久|很久以前|有一只|有一个|话说|那一天)/.test(cl);
    if (
      [...cl].length <= 90 &&
      !isNarrativeOpening &&
      (GREETING_CLAUSE_RE.test(cl) || isExplicitAnnouncement || ANNOUNCEMENT_CLAUSE_RE.test(cl))
    ) {
      idx += 1;
      continue;
    }
    break;
  }
  return rawClauses.slice(idx).join('');
}

/**
 * 校验被打断的小可回复是否已真正履约兑现既有小可承诺（P1-01 Round-5 闭环）：
 * 先统一清理控制标记并剥离任意长度的寒暄/报幕句，再统计实质履约正文字符数与生成全文占比：
 * 1) 剥离报幕后的实质正文必须 ≥30 字；
 * 2) 若已知生成全文，实质正文占清理后生成全文总长及实质生成正文长度均须 ≥50%。
 */
export function promiseFulfilledInInterruptedSpoken(
  _promiseContent: string,
  spokenText: string,
  generatedText?: string | null,
): boolean {
  const spokenClean = stripControlMarkers(typeof spokenText === 'string' ? spokenText : '');
  if (!spokenClean) return false;
  const substantiveSpoken = stripLeadingPreambleClauses(spokenClean);
  const substantiveChars = [...substantiveSpoken].length;
  if (substantiveChars < 30) return false;

  const genClean = stripControlMarkers(typeof generatedText === 'string' ? generatedText : '');
  if (genClean) {
    const genTotalLen = [...genClean].length;
    const genSubstantiveLen = [...stripLeadingPreambleClauses(genClean)].length;
    if (genTotalLen > 0 && substantiveChars * 2 < genTotalLen) {
      return false;
    }
    if (genSubstantiveLen > 0 && substantiveChars * 2 < genSubstantiveLen) {
      return false;
    }
  }
  return true;
}

class MemoryItemStore {
  private readonly db: DatabaseSync;

  constructor() {
    const dbPath = resolveDbPath();
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_item (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        confidence REAL NOT NULL DEFAULT 0.7,
        source TEXT NOT NULL DEFAULT 'voice',
        session_id TEXT NOT NULL DEFAULT '',
        source_role TEXT NOT NULL DEFAULT '',
        source_quote TEXT NOT NULL DEFAULT '',
        due_text TEXT NOT NULL DEFAULT '',
        due_at INTEGER,
        due_granularity TEXT NOT NULL DEFAULT '',
        meta TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        last_injected_at INTEGER NOT NULL DEFAULT 0,
        resolved_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_memory_item_dedup ON memory_item (account_id, type, content);
      CREATE INDEX IF NOT EXISTS idx_memory_item_sel ON memory_item (account_id, type, status);
    `);
    // schema 版本(评审 C3):v1。后续加列走 user_version 判断 + ALTER。
    const v = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (v < 1) this.db.exec('PRAGMA user_version = 1');
    // v2（R2 证据链，2026-09-03）：source_msg_id / superseded_by / valid_from / valid_to；幂等加列
    const cols = new Set((this.db.prepare('PRAGMA table_info(memory_item)').all() as { name: string }[]).map((c) => c.name));
    const adds: [string, string][] = [
      ['source_msg_id', `ALTER TABLE memory_item ADD COLUMN source_msg_id TEXT NOT NULL DEFAULT ''`],
      ['superseded_by', `ALTER TABLE memory_item ADD COLUMN superseded_by TEXT NOT NULL DEFAULT ''`],
      ['valid_from', `ALTER TABLE memory_item ADD COLUMN valid_from INTEGER`],
      ['valid_to', `ALTER TABLE memory_item ADD COLUMN valid_to INTEGER`],
    ];
    for (const [name, ddl] of adds) if (!cols.has(name)) this.db.exec(ddl);
    if (v < 2) this.db.exec('PRAGMA user_version = 2');
  }

  /**
   * 批量写入(抽取器产出)。同步原子;UNIQUE(account,type,content) ON CONFLICT IGNORE 防双链路重复写。
   * 非 promise 类写后淘汰超限最旧;promise 永不淘汰(评审 X2),active 超 8 条仅 log 警告。
   */
  addItems(accountId: string, rawItems: NewMemoryItem[]): number {
    // 安全兜底：危机内容(自伤/自杀/极端家庭压力)绝不进记忆系统——临时关键词规则，
    // 科学的儿童安全防护(实时识别+分级干预)待产品设计后叠加(见 memory-safety-filter.ts)。
    const items = rawItems.filter((it) => !isCrisisContent(it.content));
    if (!items.length) return 0;
    const now = Date.now();
    const ins = this.db.prepare(`
      INSERT INTO memory_item (id, account_id, type, content, subject, status, confidence, source,
        session_id, source_role, source_quote, due_text, due_at, due_granularity, meta,
        created_at, last_injected_at, resolved_at, source_msg_id, valid_from)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
      ON CONFLICT (account_id, type, content) DO UPDATE SET
        status = 'active',
        subject = excluded.subject,
        confidence = excluded.confidence,
        source = excluded.source,
        session_id = excluded.session_id,
        source_role = excluded.source_role,
        source_quote = excluded.source_quote,
        due_text = excluded.due_text,
        due_at = excluded.due_at,
        due_granularity = excluded.due_granularity,
        meta = excluded.meta,
        created_at = excluded.created_at,
        resolved_at = NULL,
        source_msg_id = excluded.source_msg_id,
        valid_from = excluded.valid_from,
        valid_to = NULL,
        superseded_by = ''
      WHERE memory_item.status = 'retracted'
        AND (
          memory_item.type = 'promise'
          OR memory_item.superseded_by IN (
            'spoken_truncate',
            'spoken_truncate_unheard',
            'search_handoff_retract',
            'turn_retracted',
            'excluded_feedback'
          )
        )
        AND excluded.source_msg_id != ''
        AND excluded.source_msg_id != memory_item.source_msg_id
    `);
    let added = 0;
    for (const it of items) {
      const due =
        it.type === 'promise' || it.type === 'concern'
          ? parseDue(it.due_text ?? '', now)
          : { due_at: null, due_granularity: '' };
      let metaJson = '{}';
      if (it.meta && typeof it.meta === 'object') {
        try { metaJson = JSON.stringify(it.meta).slice(0, 500); } catch { metaJson = '{}'; }
      }
      const r = ins.run(
        randomUUID(), accountId, it.type, it.content, it.subject ?? '',
        it.confidence ?? 0.7, it.source ?? 'voice',
        it.session_id ?? '', it.source_role ?? '', it.source_quote ?? '',
        it.due_text ?? '', due.due_at, due.due_granularity, metaJson, now,
        it.source_msg_id ?? '', now,
      );
      added += Number(r.changes);
      // D2.1 记忆槽位观察（2026-09-23 川哥「先数频率再决定」「通过日志而不是通过大模型观察」）：只记日志、不改结构、
      // 不打印孩子原话——约定/关心事的证据原话+内容里有没有 条件（如果/要是…）/ 推测情态（可能/也许…），
      // 以及 due_text 认不出（unknown）时是哪个时间词（≤12 字）。new=1 才是新条目（UNIQUE 去重命中的 new=0）。
      // 计数：apps/server/ops/memory-slot-stats.sh。观察够一段再决定要不要给 promise/concern 加 condition/modality 字段与扩 parseDue。
      if (it.type === 'promise' || it.type === 'concern') {
        const hay = `${it.source_quote ?? ''}\n${it.content}`;
        const cond = /如果|要是|假如|的话|万一|只要/.test(hay) ? 1 : 0;
        const modal = /可能|也许|应该|大概|好像|估计|说不定/.test(hay) ? 1 : 0;
        const unk = due.due_granularity === 'unknown' ? ` due_text=${JSON.stringify((it.due_text ?? '').slice(0, 12))}` : '';
        console.log(`[memory-slot] type=${it.type} new=${Number(r.changes)} cond=${cond} modal=${modal} due=${due.due_granularity || 'none'}${unk}`);
      }
      // 成长账本：concern 真实入库时记（changes>0 才记——UNIQUE 去重命中的不算新事件）
      if (it.type === 'concern' && Number(r.changes) > 0) {
        growthLedgerStore.record(accountId, {
          module: 'concern', dimension: '值得关心', from: '—', to: it.content,
          triggerQuote: it.content, rule: 'concern_extracted', theory: 'attachment',
          note: `记下值得关心的事：「${it.content}」${it.due_text ? `（${it.due_text}）` : ''}`,
        });
      }
    }
    // 写后治理:非 promise 超限淘汰(retracted 化,非物理删,审计保留)
    for (const [type, cap] of Object.entries(TYPE_CAP)) {
      this.db.prepare(`
        UPDATE memory_item SET status = 'retracted', resolved_at = ?, valid_to = ?, superseded_by = 'cap_evict'
        WHERE status = 'active' AND account_id = ? AND type = ? AND id NOT IN (
          SELECT id FROM memory_item WHERE status = 'active' AND account_id = ? AND type = ?
          ORDER BY created_at DESC LIMIT ${cap}
        )
      `).run(now, now, accountId, type, accountId, type);
    }
    const activePromises = this.countActive(accountId, 'promise');
    if (activePromises > PROMISE_ACTIVE_WARN) {
      console.warn(`[memory-item] account=${accountId} active promise=${activePromises} 超警戒线(不淘汰,建议人工看)`);
    }
    return added;
  }

  /** promise 兑现:按 id 精确 resolve(评审 C2:绝不按 content 子串消账)。同步记录兑现来源消息 id 以支持打断回撤。 */
  resolvePromisesByIds(
    accountId: string,
    ids: string[],
    evidence = '',
    resolvedBy?: { userMsgId?: string; assistantMsgId?: string },
  ): number {
    if (!ids.length) return 0;
    const now = Date.now();
    const userMsgId = typeof resolvedBy?.userMsgId === 'string' ? resolvedBy.userMsgId.trim() : '';
    const assistantMsgId = typeof resolvedBy?.assistantMsgId === 'string' ? resolvedBy.assistantMsgId.trim() : '';
    const upd = this.db.prepare(`
      UPDATE memory_item SET status = 'resolved', resolved_at = ?,
        meta = json_set(
          COALESCE(NULLIF(meta, ''), '{}'),
          '$.resolved_evidence', ?,
          '$.resolved_by_user_msg_id', ?,
          '$.resolved_by_assistant_msg_id', ?
        )
      WHERE id = ? AND account_id = ? AND type = 'promise' AND status = 'active'
    `);
    let n = 0;
    for (const id of ids) {
      n += Number(upd.run(now, evidence.slice(0, 120), userMsgId, assistantMsgId, id, accountId).changes);
    }
    return n;
  }

  /** LLM/系统撤销 = 软删(审计保留)。supersededBy：被谁取代（R2，如 relike:<msgId> / 新条目 id），可空。 */
  retract(accountId: string, id: string, supersededBy = ''): boolean {
    const now = Date.now();
    const r = this.db.prepare(`
      UPDATE memory_item SET status = 'retracted', resolved_at = ?, valid_to = ?, superseded_by = ?
      WHERE id = ? AND account_id = ?
    `).run(now, now, supersededBy, id, accountId);
    return Number(r.changes) > 0;
  }

  /**
   * P1-03 Round-7: 恢复某个误标 resolved 的旧承诺前，必须严格复核并返回其唯一已验证的原始来源消息 ID（verifiedOriginId）：
   * 1) 来源消息必须存在、归属同一 accountId、角色匹配、memory_excluded=false 且文本完整语义支撑该承诺（含 user 与 assistant 双向核心宾语校验）；
   * 2) 历史无 source_msg_id 的承诺按「created_at 时间上界 + 完整语义支撑 + session_id 优先」在全部候选中筛选，
   *    仅当唯一定位到 1 条可信来源消息时才重开并原子回填 source_msg_id（多条歧义或 0 条匹配均保守软撤回，绝不盲绑最新前缀消息）。
   */
  private resolveSupportingOriginId(
    accountId: string,
    row: {
      type: string;
      content: string;
      subject?: string;
      session_id?: string;
      created_at?: number;
      source_role: string;
      source_quote: string;
      due_text: string;
      source_msg_id: string;
    },
  ): string | null {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    if (!acct) return null;
    const expectedRole: 'user' | 'assistant' =
      row.source_role === 'assistant' || row.source_role === 'user'
        ? row.source_role
        : row.subject === 'child'
          ? 'user'
          : 'assistant';
    const srcId = typeof row.source_msg_id === 'string' ? row.source_msg_id.trim() : '';
    const quote = typeof row.source_quote === 'string' ? row.source_quote.trim() : '';
    const quoteBody = stripEdgeSentencePunct(quote);

    const checkOriginSupported = (origin: {
      account_id: string | null;
      role: string;
      memory_excluded?: boolean;
      text: string;
      interrupted?: boolean;
      generated_text?: string | null;
    }): boolean => {
      if (origin.account_id !== acct || origin.role !== expectedRole || origin.memory_excluded) {
        return false;
      }
      if (expectedRole === 'assistant') {
        if (row.type === 'promise') {
          return assistantPromiseSupportedBySpoken(row.content, quote, row.due_text, origin.text, {
            interrupted: origin.interrupted,
            generatedText: origin.generated_text,
          });
        }
        const cleanOrigin = stripControlMarkers(origin.text);
        return Boolean(
          origin.text &&
            quoteBody &&
            (origin.text.includes(quote) ||
              origin.text.includes(quoteBody) ||
              cleanOrigin.includes(quote) ||
              cleanOrigin.includes(quoteBody)),
        );
      }
      if (row.type === 'promise') {
        return userPromiseSupportedByText(row.content, quote, row.due_text, origin.text);
      }
      if (quoteBody) {
        const cleanOrigin = stripControlMarkers(origin.text);
        return origin.text.includes(quote) || origin.text.includes(quoteBody) || cleanOrigin.includes(quote) || cleanOrigin.includes(quoteBody);
      }
      return origin.text.trim().length > 0;
    };

    if (srcId) {
      const origin = conversationStore.getById(srcId);
      if (!origin || !checkOriginSupported(origin)) return null;
      return origin.id;
    }

    if (!quoteBody) return null;
    const maxOriginTs =
      typeof row.created_at === 'number' && Number.isFinite(row.created_at) && row.created_at > 0
        ? row.created_at + 5_000
        : null;
    let matches = conversationStore
      .findCandidateOrigins({
        accountId: acct,
        role: expectedRole,
        maxTs: maxOriginTs,
        quoteSubstring: quoteBody,
      })
      .filter((r) => checkOriginSupported(r));
    const targetSession = typeof row.session_id === 'string' ? row.session_id.trim() : '';
    if (matches.length > 1 && targetSession) {
      const sameSession = matches.filter((m) => m.session_id === targetSession);
      if (sameSession.length > 0) matches = sameSession;
    }
    return matches.length === 1 ? matches[0]!.id : null;
  }

  /**
   * 实播截断后证据失效回撤：
   * 1) 针对绑定到该 assistant 消息的 active 与 resolved 记忆（P1-03：即使已被后续轮次标 resolved，来源截断仍优先撤回），
   *    校验 source_quote + due_text + 动作 + 100% 核心宾语是否真在 spokenText 中；
   * 2) 针对由该 assistant 消息触发销账（resolved）的小可承诺，若截断后的实播文本不足以支撑兑现，复核原来源有效后恢复为 active（否则置 retracted）。
   */
  retractInvalidatedAssistantQuotes(
    accountId: string,
    assistantMsgId: string,
    spokenText: string,
    generatedText?: string | null,
  ): number {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const msgId = typeof assistantMsgId === 'string' ? assistantMsgId.trim() : '';
    if (!acct || !msgId) return 0;
    const rows = this.db
      .prepare(
        `SELECT id, type, content, source_quote, due_text FROM memory_item
         WHERE account_id = ? AND status IN ('active', 'resolved') AND source_role = 'assistant' AND source_msg_id = ?`,
      )
      .all(acct, msgId) as Array<{ id: string; type: string; content: string; source_quote: string; due_text: string }>;
    let changed = 0;
    for (const r of rows) {
      const ok =
        r.type === 'promise'
          ? assistantPromiseSupportedBySpoken(r.content, r.source_quote, r.due_text, spokenText, {
              interrupted: true,
              generatedText,
            })
          : Boolean(spokenText && r.source_quote && spokenText.includes(r.source_quote));
      if (!ok) {
        if (this.retract(acct, r.id, 'spoken_truncate')) changed += 1;
      }
    }
    // 撤销因未播尾部而被提前误标 resolved 的旧承诺（恢复前复核原始来源证据）
    const resolvedRows = this.db
      .prepare(
        `SELECT id, type, content, subject, session_id, created_at, source_role, source_quote, due_text, source_msg_id FROM memory_item
         WHERE account_id = ? AND type = 'promise' AND status = 'resolved'
           AND json_extract(meta, '$.resolved_by_assistant_msg_id') = ?`,
      )
      .all(acct, msgId) as Array<{
      id: string;
      type: string;
      content: string;
      subject: string;
      session_id: string;
      created_at: number;
      source_role: string;
      source_quote: string;
      due_text: string;
      source_msg_id: string;
    }>;
    const reopen = this.db.prepare(`
      UPDATE memory_item
      SET status = 'active',
          resolved_at = NULL,
          source_msg_id = CASE WHEN source_msg_id = '' THEN ? ELSE source_msg_id END,
          meta = json_remove(meta, '$.resolved_evidence', '$.resolved_by_user_msg_id', '$.resolved_by_assistant_msg_id')
      WHERE id = ? AND account_id = ? AND status = 'resolved'
    `);
    for (const p of resolvedRows) {
      if (p.subject !== 'child' && !promiseFulfilledInInterruptedSpoken(p.content, spokenText, generatedText)) {
        const verifiedOriginId = this.resolveSupportingOriginId(acct, p);
        if (verifiedOriginId) {
          changed += Number(reopen.run(verifiedOriginId, p.id, acct).changes);
        } else if (this.retract(acct, p.id, 'spoken_truncate')) {
          changed += 1;
        }
      }
    }
    return changed;
  }

  /**
   * 整轮回撤（如 split-ASR 搜索接管、吐槽排除或 0 字未播删除）时：
   * 1) 按关联的 conversation.id 软撤回全部 active 与 resolved 衍生记忆条目（P1-03）；
   * 2) 将该消息误触发销账（resolved）的旧承诺在复核原来源有效后恢复为 active（原来源已失效则置 retracted）。
   */
  retractBySourceMsgIds(accountId: string, msgIds: Array<string | undefined | null>, reason = 'turn_retracted'): number {
    const acct = typeof accountId === 'string' ? accountId.trim() : '';
    const ids = [...new Set(msgIds.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean))];
    if (!acct || !ids.length) return 0;
    const now = Date.now();
    const upd = this.db.prepare(
      `UPDATE memory_item SET status = 'retracted', resolved_at = ?, valid_to = ?, superseded_by = ?
       WHERE account_id = ? AND status IN ('active', 'resolved') AND source_msg_id = ?`,
    );
    const findResolvedByAsst = this.db.prepare(`
      SELECT id, type, content, subject, session_id, created_at, source_role, source_quote, due_text, source_msg_id FROM memory_item
      WHERE account_id = ? AND type = 'promise' AND status = 'resolved'
        AND json_extract(meta, '$.resolved_by_assistant_msg_id') = ?
        AND (subject != 'child' OR ? IN ('search_handoff_retract', 'turn_retracted', 'excluded_feedback', 'spec_alias_merge'))
    `);
    const findResolvedByUser = this.db.prepare(`
      SELECT id, type, content, subject, session_id, created_at, source_role, source_quote, due_text, source_msg_id FROM memory_item
      WHERE account_id = ? AND type = 'promise' AND status = 'resolved'
        AND json_extract(meta, '$.resolved_by_user_msg_id') = ?
        AND ? IN ('search_handoff_retract', 'turn_retracted', 'excluded_feedback', 'spec_alias_merge')
    `);
    const reopen = this.db.prepare(`
      UPDATE memory_item
      SET status = 'active',
          resolved_at = NULL,
          source_msg_id = CASE WHEN source_msg_id = '' THEN ? ELSE source_msg_id END,
          meta = json_remove(meta, '$.resolved_evidence', '$.resolved_by_user_msg_id', '$.resolved_by_assistant_msg_id')
      WHERE id = ? AND account_id = ? AND status = 'resolved'
    `);
    let changed = 0;
    for (const id of ids) {
      changed += Number(upd.run(now, now, reason, acct, id).changes);
    }
    const candidates = new Map<
      string,
      {
        id: string;
        type: string;
        content: string;
        subject: string;
        session_id: string;
        created_at: number;
        source_role: string;
        source_quote: string;
        due_text: string;
        source_msg_id: string;
      }
    >();
    for (const id of ids) {
      for (const row of findResolvedByAsst.all(acct, id, reason) as Array<any>) candidates.set(row.id, row);
      for (const row of findResolvedByUser.all(acct, id, reason) as Array<any>) candidates.set(row.id, row);
    }
    for (const p of candidates.values()) {
      const verifiedOriginId = this.resolveSupportingOriginId(acct, p);
      if (verifiedOriginId) {
        changed += Number(reopen.run(verifiedOriginId, p.id, acct).changes);
      } else if (this.retract(acct, p.id, reason)) {
        changed += 1;
      }
    }
    return changed;
  }

  /**
   * 撤回/淘汰过的条目按原 content 复活（2026-09-03 不喜欢撤回的对称路径）：UNIQUE(account,type,content)
   * 让同内容重插静默失败，孩子本轮又明确说不喜欢时由抽取器调用复活。只动非 active 行；返回是否复活。
   */
  reviveIfRetracted(accountId: string, type: MemoryType, content: string, sessionId = ''): boolean {
    const now = Date.now();
    const r = this.db.prepare(`
      UPDATE memory_item SET status = 'active', created_at = ?, resolved_at = NULL, session_id = ?,
        valid_from = ?, valid_to = NULL, superseded_by = ''
      WHERE account_id = ? AND type = ? AND content = ? AND status IN ('retracted', 'archived')
    `).run(now, sessionId, now, accountId, type, content);
    return Number(r.changes) > 0;
  }

  /** 家长/admin 删除 = 物理删除(评审 C4:儿童数据删除权)。 */
  hardDelete(id: string): boolean {
    const r = this.db.prepare('DELETE FROM memory_item WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }

  /** 面板用户删除:归属校验版物理删(儿童数据删除权;admin 的 hardDelete 保持原样)。 */
  hardDeleteOwned(accountId: string, id: string): boolean {
    const r = this.db.prepare('DELETE FROM memory_item WHERE id = ? AND account_id = ?').run(id, accountId);
    return r.changes > 0;
  }

  /** 按"不喜欢了"的内容撤销 preference/event 同名项(抽取器 dislike 联动用,精确 content 匹配)。 */
  retractByContent(accountId: string, type: MemoryType, content: string): boolean {
    const now = Date.now();
    const r = this.db.prepare(`
      UPDATE memory_item SET status = 'retracted', resolved_at = ?, valid_to = ?
      WHERE account_id = ? AND type = ? AND content = ? AND status = 'active'
    `).run(now, now, accountId, type, content);
    return Number(r.changes) > 0;
  }

  /**
   * 注入选取(评审 G1/X2/C4):纯 SQL 毫秒级,读路径零 LLM/零写。
   * promise ≤3:due_at 非空升序优先(快到期/已过期在前),再 created_at 最新;
   * relation 全部(≤8)/preference ≤5/emotion 最近3(30天内,顺带把过期的归档)/event 最近5(30天内)。
   */
  selectForInjection(accountId: string): {
    promises: MemoryItem[]; events: MemoryItem[]; emotions: MemoryItem[];
    relations: MemoryItem[]; preferences: MemoryItem[]; concerns: MemoryItem[];
  } {
    const now = Date.now();
    // emotion 惰性归档(30 天,评审 C4):选取前顺带执行,同步毫秒级
    this.db.prepare(`
      UPDATE memory_item SET status = 'archived'
      WHERE account_id = ? AND type = 'emotion' AND status = 'active' AND created_at < ?
    `).run(accountId, now - EMOTION_ARCHIVE_MS);
    // concern 惰性归档(M5)：due 过后 7 天(无 due 按 created_at 起算)——关心过期就翻篇
    // 归档前取待翻篇条目做成长账本记录（低频路径）
    const expiring = this.db.prepare(`
      SELECT content FROM memory_item
      WHERE account_id = ? AND type = 'concern' AND status = 'active' AND COALESCE(due_at, created_at) < ?
    `).all(accountId, now - CONCERN_ARCHIVE_AFTER_DUE_MS) as { content: string }[];
    this.db.prepare(`
      UPDATE memory_item SET status = 'archived'
      WHERE account_id = ? AND type = 'concern' AND status = 'active'
        AND COALESCE(due_at, created_at) < ?
    `).run(accountId, now - CONCERN_ARCHIVE_AFTER_DUE_MS);
    for (const e of expiring) {
      growthLedgerStore.record(accountId, {
        module: 'concern', dimension: '值得关心', from: e.content, to: '已翻篇',
        rule: 'concern_expire_7d', theory: 'setpoint',
        note: `「${e.content}」到期一周，自然翻篇`,
      });
    }

    const q = (sql: string, ...args: unknown[]) =>
      this.db.prepare(sql).all(...(args as never[])) as unknown as MemoryItem[];
    const promises = q(`
      SELECT * FROM memory_item WHERE account_id = ? AND type = 'promise' AND status = 'active'
      ORDER BY (due_at IS NULL) ASC, due_at ASC, created_at DESC LIMIT 3
    `, accountId);
    const relations = q(`
      SELECT * FROM memory_item WHERE account_id = ? AND type = 'relation' AND status = 'active'
      ORDER BY created_at DESC LIMIT 8
    `, accountId);
    const preferences = q(`
      SELECT * FROM memory_item WHERE account_id = ? AND type = 'preference' AND status = 'active'
      ORDER BY created_at DESC LIMIT 5
    `, accountId);
    const emotions = q(`
      SELECT * FROM memory_item WHERE account_id = ? AND type = 'emotion' AND status = 'active'
      ORDER BY created_at DESC LIMIT 3
    `, accountId);
    const events = q(`
      SELECT * FROM memory_item WHERE account_id = ? AND type = 'event' AND status = 'active' AND created_at > ?
      ORDER BY created_at DESC LIMIT 5
    `, accountId, now - EMOTION_ARCHIVE_MS);
    const concerns = q(`
      SELECT * FROM memory_item WHERE account_id = ? AND type = 'concern' AND status = 'active'
      ORDER BY (due_at IS NULL) ASC, due_at ASC, created_at DESC LIMIT 3
    `, accountId);
    return { promises, events, emotions, relations, preferences, concerns };
  }

  /** 注入回执:只在 fire-and-forget 异步路径调用(评审 X3:读路径绝不同步写)。 */
  markInjected(ids: string[]): void {
    if (!ids.length) return;
    const now = Date.now();
    const upd = this.db.prepare('UPDATE memory_item SET last_injected_at = ? WHERE id = ?');
    for (const id of ids) upd.run(now, id);
  }

  /** 未兑现约定(给抽取器 known 上下文 + resolve 短 id 映射用)。 */
  /** 兴趣 dislike 对撞用（2026-08-23）：该账号 active 的「不喜欢」类偏好条目。 */
  listActiveDislikes(accountId: string): MemoryItem[] {
    return this.db
      .prepare(
        `SELECT * FROM memory_item WHERE account_id = ? AND status = 'active'
         AND type = 'preference' AND content LIKE '不喜欢%' ORDER BY created_at DESC`,
      )
      .all(accountId) as MemoryItem[];
  }

  listActivePromises(accountId: string): MemoryItem[] {
    return this.db.prepare(`
      SELECT * FROM memory_item WHERE account_id = ? AND type = 'promise' AND status = 'active'
      ORDER BY created_at ASC
    `).all(accountId) as unknown as MemoryItem[];
  }

  /** admin/家长端:列该账号全部(archived 的 emotion 不返回原文——评审 C4,只给趋势统计)。 */
  listByAccount(accountId: string): { items: MemoryItem[]; archived_emotion_count: number } {
    const items = this.db.prepare(`
      SELECT * FROM memory_item WHERE account_id = ? AND NOT (type = 'emotion' AND status = 'archived')
      ORDER BY created_at DESC
    `).all(accountId) as unknown as MemoryItem[];
    const row = this.db.prepare(`
      SELECT COUNT(*) AS c FROM memory_item WHERE account_id = ? AND type = 'emotion' AND status = 'archived'
    `).get(accountId) as { c: number };
    return { items, archived_emotion_count: row?.c ?? 0 };
  }

  private countActive(accountId: string, type: MemoryType): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) AS c FROM memory_item WHERE account_id = ? AND type = ? AND status = ?',
    ).get(accountId, type, 'active') as { c: number };
    return row?.c ?? 0;
  }

  /** 测试清理用。 */
  deleteByAccountId(accountId: string): void {
    this.db.prepare('DELETE FROM memory_item WHERE account_id = ?').run(accountId);
  }

  /** 全库隔离对照（运营台租户隔离白盒）：active 总数 + 涉及账号数——与单账号计数并排展示数据边界。 */
  globalStats(): { total_active: number; distinct_accounts: number } {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT account_id) AS a FROM memory_item WHERE status = 'active'`,
    ).get() as { n: number; a: number };
    return { total_active: Number(row?.n ?? 0), distinct_accounts: Number(row?.a ?? 0) };
  }

  /** 逐账号统计（全局隔离总览）：total 含 retracted/archived——孤儿检查要看全状态，悬空数据不因下架而豁免。 */
  perAccountStats(): Array<{ account_id: string; active_n: number; total_n: number }> {
    return this.db.prepare(`
      SELECT account_id,
             SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_n,
             COUNT(*) AS total_n
      FROM memory_item GROUP BY account_id
    `).all() as Array<{ account_id: string; active_n: number; total_n: number }>;
  }
}

export const memoryItemStore = new MemoryItemStore();
