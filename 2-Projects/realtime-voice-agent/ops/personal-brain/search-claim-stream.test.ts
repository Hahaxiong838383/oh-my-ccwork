import assert from 'node:assert/strict';
import test from 'node:test';
import { createSearchClaimFilter } from './search-claim-stream.js';

const FALLBACK = '要查询资料，请说“帮我查一下”，再加上具体问题。';

test('releases first-person conversational clauses immediately at full-width comma or colon', () => {
  const f = createSearchClaimFilter(true);
  assert.equal(f.feed('我觉得这件事挺有意思'), '');
  const firstClause = f.feed('，');
  assert.equal(firstClause, '我觉得这件事挺有意思，');
  const rest = f.feed('其实你可以先试试看。') + f.flush();
  assert.equal(rest, '其实你可以先试试看。');

  const f2 = createSearchClaimFilter(true);
  assert.equal(f2.feed('小可想跟你说：'), '小可想跟你说：');
  assert.equal(f2.feed('今天早点休息吧。') + f2.flush(), '今天早点休息吧。');
});

test('still blocks direct and post-comma ungrounded search or denial claims', () => {
  for (const bad of [
    '我这就帮你查一下今天的新闻。',
    '小可正在联网搜资料，稍等。',
    '我现在还查不到外面的实时新闻。',
    '稍等一下。',
    '好的，查到了三条消息。',
  ]) {
    const f = createSearchClaimFilter(true);
    let out = '';
    for (const ch of bad) out += f.feed(ch);
    out += f.flush();
    assert.equal(out, FALLBACK, `expected fallback for: ${bad}`);
  }

  // Split denial across a comma: first safe clause streams, denial suffix is caught and replaced
  const split = createSearchClaimFilter(true);
  let chunks: string[] = [];
  for (const ch of '我是你的语音伙伴，还查不到外面的实时新闻。') {
    const s = split.feed(ch);
    if (s) chunks.push(s);
  }
  const tail = split.flush();
  if (tail) chunks.push(tail);
  assert.equal(chunks[0], '我是你的语音伙伴，');
  assert.equal(chunks.slice(1).join(''), FALLBACK);
});
