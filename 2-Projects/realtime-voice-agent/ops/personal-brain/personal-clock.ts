// Remove spoken scaffolding only for a complete clock question. Keep its place and
// calendar referent intact so the shared resolver can distinguish cities and time zones.
const interruption = /^\s*(?:小可[\s，,、]*)?(?:先停一下|停一下|先等一下|等一下|打断一下)[\s，,、。！!]*/u;
const speechPrefix = /^(?:(?:小可|嗯+|啊+|呃+|那个|对了|顺便问(?:一下|下)?|顺便|话说|其实|另外|我忘了|我想确认(?:一下|下)?|你知道|先问一下|那(?=你|帮我|请|查|记住|今天)|请问|麻烦|请|你+帮我|帮我|你+给我|你+|给我|我想知道|告诉我|查一下|查查|查一查|查询一下|看一下|看看|问一下|说一下)[\s，,、]*)+/u;
const announceTime = /^(?:小可[，,、\s]*)?(?:(?:请(?:你)?|麻烦(?:你)?|(?:你)?(?:能不能|可以|能))[，,、\s]*)?(?:(?:帮我|给我)[，,、\s]*)?(?:现在)?报(?:时|个时|(?:个|一下|下)?(?:(?:现在|当前)的)?时间)(?:了|吧|吗|啊|呀|呢)?[。！？.!?\s]*$/u;
const dayQuestion = /(?:今天|今日|现在)(?:是|的)?(?:几月几[日号]|几[日号]|什么日期|星期几|礼拜几|周几|日期)[啊呢呀吗吧？?。，!！\s]*$/u;
const timeQuestion = /(?:现在|此刻|时间)(?:是)?几点(?:钟|了)?[啊呢呀吗吧？?。，!！\s]*$/u;
const cityBareTimeQuestion = /(?:北京|上海|广州|深圳|杭州|成都|重庆|武汉|南京|西安|天津|苏州|郑州|长沙|香港|澳门|台北|纽约|洛杉矶|芝加哥|丹佛|旧金山|伦敦|巴黎|柏林|东京|日本|首尔|韩国|新加坡|悉尼|墨尔本|迪拜|莫斯科|多伦多|温哥华|曼谷|印度|新德里|奥克兰|夏威夷|檀香山)几点(?:钟|了)?[啊呢呀吗吧？?。，!！\s]*$/u;
const unsafeCompound = /[「」『』“”"‘’]|(?:如果|要是|假设|假如|举个例子|打个比方|他(?:曾经)?说|她(?:曾经)?说|不要记|别记|不用记|密码|密钥|口令|银行卡|身份证)/u;

export function spokenClock(text:string) {
  const interrupted = text.replace(interruption, '') || text;
  if (announceTime.test(interrupted.trim())) return {text:'现在几点',remember:false};
  if (!dayQuestion.test(interrupted) && !timeQuestion.test(interrupted) && !cityBareTimeQuestion.test(interrupted)) {
    return {text:interrupted,remember:false};
  }
  const question = interrupted.trim().replace(speechPrefix,'');
  const remember = /^(?:记住|记下|记一下|记着)[\s，,、]*/u;
  const hasRemember = remember.test(question) && dayQuestion.test(question);
  const core = (hasRemember ? question.replace(remember,'') : question)
    .replace(/(今天|今日)(?:[\s，,、]*\1)+/gu,'$1');
  return {text:core,remember:hasRemember};
}

export type QueryAndRemember = {
  queryText: string;
  label: string;
  quote: string;
};

/**
 * Parse a two-step “query date/fact first, then remember it as <label>” utterance,
 * e.g. “纽约今天几号，记作出差第一天” or “查一下纽约今天几号，把它记成出差第一天”.
 */
export function parseQueryAndRemember(input: string): QueryAndRemember | undefined {
  const normalized = input.normalize('NFKC').trim();
  if (!normalized || normalized.length > 200 || unsafeCompound.test(normalized)) return;
  const cleaned = normalized.replace(interruption, '').replace(/[。！!]+$/u, '').trim();
  const m = /^(.+?)[,，;；。\s]+(?:顺便|然后|再|并|并且)?(?:请(?:你)?|帮我)?(?:把(?:它|这一天|这个日期|今天))?(?:记作|记为|记成|保存为|存为|算作)(?:我的|我们的)?([\p{L}\p{N}]{2,24})$/u.exec(cleaned);
  if (!m) return;
  const queryPart = m[1].trim().replace(/[？?]+$/u, '');
  const label = m[2].trim();
  if (!dayQuestion.test(queryPart)) return;
  if (/[，,。；;？?！!：:、\n<>\[\]{}/\\]/u.test(label) || /^(?:什么|这个|那个|今天|明天|昨天)$/u.test(label)) return;
  const core = spokenClock(queryPart).text;
  return { queryText: core, label, quote: input.trim() };
}

/** Extract the verified absolute date (YYYY年M月D日) from a clock answer string. */
export function extractResolvedDate(clockAnswer: string): string | undefined {
  return /(\d{4}年\d{1,2}月\d{1,2}日)/u.exec(clockAnswer)?.[1];
}

const day = '(?:哪天|哪一天|哪一日|几月几[日号]|几号|什么时候)';
const contact = '(?:认识|相识|第一次(?:认识|见面|聊天)|初次(?:相识|见面|聊天)|开始聊天)';
const durationContact = '(?:认识|相识|开始聊天)';
const parties = '(?:我们(?:俩)?|咱们(?:俩)?|咱俩|我和你|你和我)';
const modalLead = '(?:[哎诶嗯啊哦噢那好行]+)?';
const contactQuestion = new RegExp('^' + modalLead + '(?:小可)?(?:你(?:还)?记得|请问|你知道|那)?' + parties +
  '(?:(?:是|在)?' + day + '(?:才|开始)?' + contact + '|(?:是)?' + contact + '(?:的(?:第一天|那天|日期|日子|时间))?(?:是|在)?' + day + ')(?:的|来着|啊|呀|呢|吗|了)*$', 'u');
const contactDurationQuestion = new RegExp('^' + modalLead + '(?:小可)?(?:你(?:还)?记得|请问|你知道|算算|那)?' + parties +
  '(?:已经|到现在|到今天|一共|总共)?' + durationContact + '(?:有|了)?(?:多久|多长时间|多少天|几天)(?:了|啦|啊|呀|呢|吗|来着)*$', 'u');

export function asksFirstContact(text:string, prior:readonly {role:string;content:string}[]) {
  const t=text.trim().replace(/[，,。？?！!\s]/gu,'');
  if (contactQuestion.test(t) || contactDurationQuestion.test(t)) return true;
  if (!/^(?:[哎诶嗯啊哦噢那好行]+)?(?:那|那么)?(?:[一二三四五六七八九十百两零\d]+(?:来|多)?天的)?(?:第一天|头一天)(?:是)?(?:几号|几月几[号日]|哪天|哪一天|什么时候)(?:来着|呢|啊|呀)?$/u.test(t)) return false;
  return prior.slice(-2).some(turn=>/最早记录到我们互动|(?:咱们|我们|咱俩|我和你|你和我)(?:已经|刚|才)?认识(?:了|有|快|大约|大概|[十百一二三四五六七八九两0-9天])|咱们第一次聊天|我们第一次聊天/u.test(turn.content));
}

export function firstContactAnswer(firstSeen:number|undefined, now = Date.now(), questionText = '') {
  if (!firstSeen || !Number.isFinite(firstSeen)) return '我没有可核实的首次互动日期。';
  const date = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric'}).format(firstSeen);
  if (/(?:多久|多长时间|多少天|几天)/u.test(questionText)) {
    const startDay = resolveDateInTimeZone('Asia/Shanghai', 0, firstSeen);
    const curDay = resolveDateInTimeZone('Asia/Shanghai', 0, Number.isFinite(now) ? now : Date.now());
    const startUtc = Date.UTC(startDay.year, startDay.month - 1, startDay.day);
    const curUtc = Date.UTC(curDay.year, curDay.month - 1, curDay.day);
    const days = Math.max(1, Math.round((curUtc - startUtc) / 86_400_000) + 1);
    return '按北京时间，这个私人版最早记录到我们互动是在' + date + '，到今天已经认识' + days + '天啦。';
  }
  return '按北京时间，这个私人版最早记录到我们互动是在'+date+'。';
}

export const CITY_TIMEZONES: Readonly<Record<string, string>> = Object.freeze({
  北京: 'Asia/Shanghai', 上海: 'Asia/Shanghai', 中国: 'Asia/Shanghai', 广州: 'Asia/Shanghai',
  深圳: 'Asia/Shanghai', 杭州: 'Asia/Shanghai', 成都: 'Asia/Shanghai', 重庆: 'Asia/Shanghai',
  武汉: 'Asia/Shanghai', 南京: 'Asia/Shanghai', 西安: 'Asia/Shanghai', 天津: 'Asia/Shanghai',
  苏州: 'Asia/Shanghai', 郑州: 'Asia/Shanghai', 长沙: 'Asia/Shanghai',
  香港: 'Asia/Hong_Kong', 澳门: 'Asia/Macau', 台北: 'Asia/Taipei',
  纽约: 'America/New_York', 洛杉矶: 'America/Los_Angeles', 芝加哥: 'America/Chicago',
  丹佛: 'America/Denver', 旧金山: 'America/Los_Angeles', 伦敦: 'Europe/London',
  巴黎: 'Europe/Paris', 柏林: 'Europe/Berlin', 东京: 'Asia/Tokyo', 日本: 'Asia/Tokyo',
  首尔: 'Asia/Seoul', 韩国: 'Asia/Seoul', 新加坡: 'Asia/Singapore',
  悉尼: 'Australia/Sydney', 墨尔本: 'Australia/Melbourne', 迪拜: 'Asia/Dubai',
  莫斯科: 'Europe/Moscow', 多伦多: 'America/Toronto', 温哥华: 'America/Vancouver',
  曼谷: 'Asia/Bangkok', 印度: 'Asia/Kolkata', 新德里: 'Asia/Kolkata',
  奥克兰: 'Pacific/Auckland', 夏威夷: 'Pacific/Honolulu', 檀香山: 'Pacific/Honolulu',
});

export function resolveCityTimezone(place: string): string | undefined {
  const cleaned = place.trim().replace(/市$/u, '');
  return CITY_TIMEZONES[cleaned];
}

export type ZonedCalendarDate = {
  iana: string;
  year: number;
  month: number;
  day: number;
  isoDate: string;
  weekday: string;
  zhDate: string;
};

/**
 * Resolve an absolute calendar date in the target city's IANA timezone,
 * shifting by whole calendar days (immune to DST 23h/25h transitions).
 */
export function resolveDateInTimeZone(iana: string, dayOffset = 0, now = Date.now()): ZonedCalendarDate {
  if (!Number.isFinite(now) || !Number.isInteger(dayOffset)) {
    throw new Error('invalid_date_resolution_args');
  }
  const baseParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: iana, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const y = Number(baseParts.find((p) => p.type === 'year')?.value);
  const m = Number(baseParts.find((p) => p.type === 'month')?.value);
  const d = Number(baseParts.find((p) => p.type === 'day')?.value);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    throw new Error('invalid_timezone');
  }
  const shifted = new Date(Date.UTC(y, m - 1, d + dayOffset, 12, 0, 0));
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const dayNum = shifted.getUTCDate();
  const weekday = '星期' + '日一二三四五六'[shifted.getUTCDay()];
  const pad = (n: number) => String(n).padStart(2, '0');
  const isoDate = `${year}-${pad(month)}-${pad(dayNum)}`;
  return { iana, year, month, day: dayNum, isoDate, weekday, zhDate: `${year}年${month}月${dayNum}日` };
}

export type WeatherCalendarDate = {year?: number; month: number; day: number};
const chinese = '零〇一二两三四五六七八九十';
const monthDay = `(?:[0-9]{1,2}|[${chinese}]{1,3})`;
const year = '(?:[0-9]{4}|[零〇一二三四五六七八九]{4})';
const dateToken = new RegExp(
  `(?<![0-9${chinese}/.-])(?:(?:(${year})年)?(${monthDay})月(${monthDay})(?:日|号)?|([0-9]{4})([-/.])([0-9]{1,2})\\5([0-9]{1,2})|([0-9]{1,2})[-/]([0-9]{1,2}))(?![0-9${chinese}/-])`, 'gu',
);

function numberOf(s: string): number {
  if (/^\d+$/u.test(s)) return Number(s);
  const d = (c: string) => '零一二三四五六七八九'.indexOf(c.replace('〇','零').replace('两','二'));
  const ten = s.indexOf('十');
  if (ten < 0) return Number([...s].map(d).join(''));
  if (s.length > 3 || ten > 1 || s.length - ten > 2 || s.lastIndexOf('十') !== ten) return NaN;
  return (ten === 0 ? 1 : d(s[0])) * 10 + (ten === s.length - 1 ? 0 : d(s[ten+1]));
}

// Match the date as a single unit before punctuation cleanup. Multiple dates require clarification.
export function weatherCalendarDate(text: string) {
  const matches = [...text.matchAll(dateToken)];
  if (!matches.length) return;
  const [m] = matches;
  const y = m[1] || m[4];
  const date: WeatherCalendarDate = {month:numberOf(m[2] || m[6] || m[8]), day:numberOf(m[3] || m[7] || m[9])};
  if (y) date.year = numberOf(y);
  // Without an explicit year, February 29 can be valid. Window matching below determines availability.
  const leapYear = date.year ?? 2000;
  const value = new Date(Date.UTC(leapYear, date.month - 1, date.day));
  const valid = matches.length === 1 && value.getUTCFullYear() === leapYear && value.getUTCMonth()+1 === date.month && value.getUTCDate() === date.day;
  return {date, valid, multiple: matches.length > 1, withoutDate: text.replace(dateToken, '')};
}

export function weatherCalendarOffset(date: WeatherCalendarDate, iana: string, now: number): 0|1|2|undefined {
  for (const offset of [0,1,2] as const) {
    const local = resolveDateInTimeZone(iana,offset,now);
    if ((date.year === undefined || date.year === local.year) && date.month === local.month && date.day === local.day) return offset;
  }
}
