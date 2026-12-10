import assert from 'node:assert/strict';
import test from 'node:test';
import {articlePublication, officialEvidence} from './official-evidence.js';
import {reportSource} from './report-evidence.js';

test('retains the published result-count range when a long technical guide would crowd it out', async t => {
  const query = '请查 Atlas Search 每次最多能返回多少条记录？';
  const preamble = Array.from({length:40}, (_, i) => 'Atlas Search 可以返回搜索条目的网页地址、标题与摘要，接口示例和请求的更多细节见下面的文档章节 '+i+'。').join('\n');
  const sources = [
    {url:'https://docs.example.org/cn', title:'Atlas Search', content:preamble+'\ncount | integer | 选填 | 返回条数，2～37。'},
    {url:'https://docs.example.org/en', title:'Atlas Search', content:preamble+'\nThe number of results to return, between 2 and 37.'},
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json({results:sources}));
  const rows = await officialEvidence(query,'unit-fixture',new AbortController().signal,()=>{});
  assert.equal(rows.length,2);
  assert.match(rows[0].text,/返回条数，2～37/u);
  assert.match(rows[1].text,/number of results to return, between 2 and 37/iu);
});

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
