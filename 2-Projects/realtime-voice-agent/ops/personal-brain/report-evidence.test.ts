import assert from 'node:assert/strict';
import test from 'node:test';
import {articlePublication} from './official-evidence.js';
import {reportSource} from './report-evidence.js';

test('reads a printed publication date and ignores dates inside article prose',()=>{
  assert.equal(articlePublication('网页导航\n2024-06-30 12:57 来源： 新华社\n事件发生于前一天。'),'2024-06-30');
  assert.equal(articlePublication('发布时间：2026-12-04\n去年11月曾有相关报道。'),'2026-12-04');
  for(const s of ['2024-06-30 正式通车','更新日期：2026-12-05','发布时间：2026-02-31',
    '发布日期：2026-11-02\n发布日期：2026-11-03'])assert.equal(articlePublication(s),undefined);
});

test('ties a same-day dispatch to the confirmed publication day only',()=>{
  const event='新华社深圳6月30日电 深圳至中山跨江通道6月30日建成开通。';
  const source=(date:string|null,quote:string)=>reportSource('通道报道','https://paper.example.org/a',date,quote);
  assert.equal(source('2024-06-30',event).event_date,'2024-06-30');
  assert.equal(source(null,event).quote,event.slice(0,-1));
  for(const [date,quote] of [[null,event],['2024-07-01',event],['2024-06-30',event.replace('通道6','通道去年6')],
    ['2024-06-30',event.replace('通道6','通道预计6')],['2024-06-30',event.replace('开通。','开通并于7月1日正式投运。')]] as const)
    assert.equal(source(date,quote).event_date,undefined);
});
