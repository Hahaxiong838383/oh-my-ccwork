import assert from 'node:assert/strict';
import test from 'node:test';
import {spokenClock,asksFirstContact,firstContactAnswer,resolveCityTimezone,resolveDateInTimeZone} from './personal-clock.ts';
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
test('首次互动要有明确关系指代或本轮承接',()=>{
  for (const q of ['我们是哪天认识的','我们第一次聊天是几号','咱们认识的第一天是哪天']) assert.ok(asksFirstContact(q,[]),q);
  const q='十来天的第一天是几号';
  assert.ok(asksFirstContact(q,[{role:'assistant',content:'咱们认识十来天啦'}]));
  for (const content of ['这次旅行一共十来天','咱们认识的那个朋友去旅游了']) assert.equal(asksFirstContact(q,[{role:'user',content}]),false);
  assert.equal(asksFirstContact('我们认识的那个朋友开会是几号',[]),false);
  assert.match(firstContactAnswer(Date.parse('2025-02-01T17:00:00Z')),/2025年2月2日/);
  assert.match(firstContactAnswer(undefined),/没有可核实/);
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
