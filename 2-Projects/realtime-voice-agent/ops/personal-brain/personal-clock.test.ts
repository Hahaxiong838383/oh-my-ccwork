import assert from 'node:assert/strict';
import test from 'node:test';
import {spokenClock,asksFirstContact,firstContactAnswer,parseQueryAndRemember,extractResolvedDate,resolveCityTimezone,resolveDateInTimeZone} from './personal-clock.ts';
import {resolveClock,answerClock} from '../../../P003GameDemo20260513/apps/server/src/tools/clock-query.ts';

test('口语日期保留地点和记忆指令，跨日按实际时区',()=>{
  const now=Date.parse('2026-12-09T17:00:00Z');
  for (const [question,match,remember] of [
    ['啊那你记住今天今天几号',/12月10日/,true],
    ['你你记住今天是几号',/12月10日/,true],
    ['你查一下今天是几号',/12月10日/,false],
    ['小可，请帮我看看纽约今天几号',/纽约.*12月9日/,false],
    ['对了，东京今天几号',/东京.*12月10日/,false],
    ['顺便问下伦敦今天是几号',/伦敦.*12月9日/,false],
    ['我忘了今天是几月几号',/12月10日/,false],
    ['请问美国今天几号',/好几个时区/,false],
    ['麻烦查一下利马今天星期几',/利马.*城市/,false],
    ['纽约现在几点',/纽约现在/,false],
  ] as const) {
    const parsed=spokenClock(question);
    assert.equal(parsed.remember,remember);
    const clock=resolveClock(parsed.text); assert.ok(clock);
    assert.match(answerClock(clock,now),match);
  }
  for (const text of ['如果他说“今天几号”','不要告诉我今天几号','请翻译今天是几号','你查一下今天天气怎么样']) {
    assert.equal(resolveClock(spokenClock(text).text),null,text);
  }
});
test('整句请求报当前时间；引用、将来动作和事件时间保留原意',()=>{
  const now=Date.parse('2026-12-10T01:00:00Z');
  for (const text of ['报时间','请帮我报个时间','报时间了','小可，麻烦你帮我报一下现在的时间。','你能不能给我报个时间吗？']) {
    const parsed=spokenClock(text);
    assert.equal(parsed.remember,false);
    const clock=resolveClock(parsed.text,['上海的天气怎么样']);
    assert.equal(clock?.kind,'clock',text);
    assert.match(answerClock(clock!,now),/北京时间上午九点整/,text);
  }
  for (const text of ['我待会儿自己报时间','十分钟后提醒我报时间','不要报时间','他说“报时间”','把这句翻成英文：报时间',
    '出发报时间','登机报时间','报时间是什么意思','登机时间是什么时候']) {
    assert.deepEqual(spokenClock(text),{text,remember:false});
    assert.equal(resolveClock(text,['上海的天气怎么样']),null,text);
  }
});

test('首次互动要有明确关系指代或本轮承接',()=>{
  for (const q of ['我们是哪天认识的','我们第一次聊天是几号','咱们认识的第一天是哪天','哎我们认识多久了','嗯咱们认识多少天了']) assert.ok(asksFirstContact(q,[]),q);
  const q='十来天的第一天是几号';
  assert.ok(asksFirstContact(q,[{role:'assistant',content:'咱们认识十来天啦'}]));
  for (const content of ['这次旅行一共十来天','咱们认识的那个朋友去旅游了']) assert.equal(asksFirstContact(q,[{role:'user',content}]),false);
  assert.equal(asksFirstContact('我们认识的那个朋友开会是几号',[]),false);
  assert.match(firstContactAnswer(Date.parse('2025-02-01T17:00:00Z')),/2025年2月2日/);
  assert.match(firstContactAnswer(Date.parse('2026-11-26T04:00:00Z'), Date.parse('2026-12-15T07:45:28Z'), '哎我们认识多久了'), /2026年11月26日.*20天/);
  assert.match(firstContactAnswer(undefined),/没有可核实/);
});
test('scenario 11: 先查询再记下解析与跨日时区日期抽取',()=>{
  const crossDay = Date.parse('2026-12-10T01:00:00Z'); // Beijing 12-10, New York 12-09
  const parsed = parseQueryAndRemember('纽约今天几号，记作出差第一天');
  assert.ok(parsed);
  assert.equal(parsed.label, '出差第一天');
  const clock = resolveClock(parsed.queryText);
  assert.equal(clock?.kind, 'clock');
  const nyAnswer = answerClock(clock!, crossDay);
  assert.equal(extractResolvedDate(nyAnswer), '2026年12月9日');
  const bjAnswer = answerClock(resolveClock('北京今天几号')!, crossDay);
  assert.equal(extractResolvedDate(bjAnswer), '2026年12月10日');

  assert.equal(parseQueryAndRemember('查一下纽约今天几号，把它记成出差第一天')?.label, '出差第一天');
  assert.equal(parseQueryAndRemember('美国今天几号，记作出差第一天')?.queryText, '美国今天几号');
  for (const neg of [
    '纽约今天几号',
    '如果纽约今天几号就记作出差第一天',
    '他说纽约今天几号记作出差第一天',
    '纽约今天几号，不要记作出差第一天',
    '帮我记一下今天几号',
  ]) assert.equal(parseQueryAndRemember(neg), undefined, neg);
});

test('目标城市时区绝对日期解析与跨日验证（含 2026-12-10 01:00 UTC）',()=>{
  const fixed=Date.parse('2026-12-10T01:00:00Z');
  const bjToday=resolveDateInTimeZone(resolveCityTimezone('北京')!,0,fixed);
  const nyToday=resolveDateInTimeZone(resolveCityTimezone('纽约')!,0,fixed);
  assert.equal(bjToday.isoDate,'2026-12-10');
  assert.equal(bjToday.day,10);
  assert.equal(nyToday.isoDate,'2026-12-09');
  assert.equal(nyToday.day,9);
  const nyTomorrow=resolveDateInTimeZone(resolveCityTimezone('纽约')!,1,fixed);
  assert.equal(nyTomorrow.isoDate,'2026-12-10');
  const bjAfterTomorrow=resolveDateInTimeZone(resolveCityTimezone('北京市')!,2,fixed);
  assert.equal(bjAfterTomorrow.isoDate,'2026-12-12');
  const parsed=spokenClock('顺便问一下北京几点');
  const clock=resolveClock(parsed.text);
  assert.ok(clock);
  assert.match(answerClock(clock,fixed),/上午九点整/);
  assert.equal(resolveClock(spokenClock('纽约今天几点开门').text),null);
});

test('公历预报按目标城市的当地日期匹配窗口，支持跨年和闰日', async () => {
  const {weatherCalendarDate, weatherCalendarOffset} = await import('./personal-clock.ts');
  const now = Date.parse('2026-12-31T02:00:00Z');
  const parse = (text: string) => {
    const found = weatherCalendarDate(text);
    assert.ok(found?.valid, text);
    return found.date;
  };
  const jan2 = parse('二〇二七年一月二日');
  assert.equal(weatherCalendarOffset(jan2, 'Asia/Shanghai', now), 2);
  assert.equal(weatherCalendarOffset(jan2, 'America/New_York', now), undefined);
  assert.equal(weatherCalendarOffset(parse('12/31'), 'America/New_York', now), 1);
  assert.equal(weatherCalendarOffset(parse('2月29号'), 'Asia/Shanghai', Date.parse('2028-02-27T17:01Z')), 1);
  assert.equal(weatherCalendarDate('2027-02-29')?.valid, false);
  assert.equal(weatherCalendarDate('12月1日到12月2日')?.valid, false);
});
