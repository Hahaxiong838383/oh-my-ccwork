// Remove spoken scaffolding only for a complete clock question. Keep its place and
// calendar referent intact so the shared resolver can distinguish cities and time zones.
const interruption = /^\s*(?:小可[\s，,、]*)?(?:先停一下|停一下|先等一下|等一下|打断一下)[\s，,、。！!]*/u;
const speechPrefix = /^(?:(?:小可|嗯+|啊+|呃+|那个|对了|顺便问(?:一下|下)?|顺便|话说|其实|另外|我忘了|我想确认(?:一下|下)?|你知道|先问一下|那(?=你|帮我|请|查|记住|今天)|请问|麻烦|请|你+帮我|帮我|你+给我|你+|给我|我想知道|告诉我|查一下|查查|查一查|查询一下|看一下|看看|问一下|说一下)[\s，,、]*)+/u;
const dayQuestion = /(?:今天|今日|现在)(?:是|的)?(?:几月几[日号]|几[日号]|什么日期|星期几|礼拜几|周几|日期)[啊呢呀吗吧？?。，!！\s]*$/u;
const timeQuestion = /(?:现在|此刻|时间)(?:是)?几点(?:钟|了)?[啊呢呀吗吧？?。，!！\s]*$/u;

export function spokenClock(text:string) {
  const interrupted = text.replace(interruption, '') || text;
  if (!dayQuestion.test(interrupted) && !timeQuestion.test(interrupted)) return {text:interrupted,remember:false};
  const question = interrupted.trim().replace(speechPrefix,'');
  const remember = /^(?:记住|记下|记一下|记着)[\s，,、]*/u;
  const hasRemember = remember.test(question) && dayQuestion.test(question);
  const core = (hasRemember ? question.replace(remember,'') : question)
    .replace(/(今天|今日)(?:[\s，,、]*\1)+/gu,'$1');
  return {text:core,remember:hasRemember};
}

const day = '(?:哪天|哪一天|哪一日|几月几[日号]|几号|什么时候)';
const contact = '(?:认识|相识|第一次(?:认识|见面|聊天)|初次(?:相识|见面|聊天)|开始聊天)';
const parties = '(?:我们(?:俩)?|咱们(?:俩)?|咱俩|我和你|你和我)';
const contactQuestion = new RegExp('^(?:小可)?(?:你(?:还)?记得|请问|你知道|那)?' + parties +
  '(?:(?:是|在)?' + day + '(?:才|开始)?' + contact + '|(?:是)?' + contact + '(?:的(?:第一天|那天|日期|日子|时间))?(?:是|在)?' + day + ')(?:的|来着|啊|呀|呢|吗|了)*$', 'u');

export function asksFirstContact(text:string, prior:readonly {role:string;content:string}[]) {
  const t=text.trim().replace(/[，,。？?！!\s]/gu,'');
  if (contactQuestion.test(t)) return true;
  if (!/^(?:那|那么)?(?:[一二三四五六七八九十百两零\d]+(?:来|多)?天的)?(?:第一天|头一天)(?:是)?(?:几号|几月几[号日]|哪天|哪一天|什么时候)(?:来着|呢|啊|呀)?$/u.test(t)) return false;
  return prior.slice(-2).some(turn=>/最早记录到我们互动|(?:咱们|我们|咱俩|我和你|你和我)(?:已经|刚|才)?认识(?:了|有|快|大约|大概|[十百一二三四五六七八九两0-9天])|咱们第一次聊天|我们第一次聊天/u.test(turn.content));
}

export function firstContactAnswer(firstSeen:number|undefined) {
  if (!firstSeen || !Number.isFinite(firstSeen)) return '我没有可核实的首次互动日期。';
  const date = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric'}).format(firstSeen);
  return '按北京时间，这个私人版最早记录到我们互动是在'+date+'。';
}
