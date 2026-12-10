import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLinkRequest } from './link-question.js';

test('a pasted URL requests a summary and keeps its path, query and fragment', () => {
  const url = 'https://example.org/资料/Alpha_(beta)?lang=zh&v=1.2#sec-3';
  assert.deepEqual(parseLinkRequest('《' + url + '》。'), {
    kind: 'url', url, question: '请总结这篇网页的主要内容。',
  });
  assert.deepEqual(parseLinkRequest(url + '，文中提到的产品什么时候上市？'), {
    kind: 'url', url, question: '文中提到的产品什么时候上市？',
  });
  assert.deepEqual(parseLinkRequest('这份报告的作者是谁？ ' + url), {
    kind: 'url', url, question: '这份报告的作者是谁？',
  });
});

test('public host spellings, Markdown and lengthy links remain readable', () => {
  const long = 'https://example.org/read/' + 'a'.repeat(1500) + '?id=123';
  for (const [input, url] of [
    [long, long], ['读下网页 example.org/a', 'https://example.org/a'],
    ['example.com/docs', 'https://example.com/docs'],
    ['看看[说明](https://example.org/guide_(new))', 'https://example.org/guide_(new)'],
    ['www.example.org/r?next=https://example.net/', 'https://www.example.org/r?next=https://example.net/'],
  ]) {
    const r = parseLinkRequest(input);
    assert.equal(r?.kind, 'url', input);
    if (r?.kind === 'url') assert.equal(r.url, url);
  }
});

test('multiple URLs require one explicit choice in bounds', () => {
  const a = 'https://example.org/a', b = 'https://example.org/b';
  for (const input of [a + '、' + b, a + ',' + b, a + ' ' + b + '，两者的第一条规定各写了什么？', '读第三个：' + a + ' ' + b, '第一条和第二条都读：' + a + ' ' + b]) {
    assert.deepEqual(parseLinkRequest(input), { kind: 'ambiguous' }, input);
  }
  for (const choice of ['只读第２条', '请总结后者', '看第二个链接']) {
    const r = parseLinkRequest(a + '\n' + b + '。' + choice);
    assert.equal(r?.kind === 'url' && r.url, b);
  }
});

test('read or question a specific recent citation in spoken Chinese', () => {
  for (const [q, index] of [
    ['小可，读一下刚才第二条出处', 1], ['刚才第十二个链接里说了什么？', 11],
    ['打开第 3 条新闻的原文', 2], ['读一下刚才搜索结果里的第一条', 0],
    ['刚才第二个来源什么时候发布的？', 1], ['刚才第二条报道说了啥？', 1], ['读第二条来源里的第一项数据', 1],
    ['帮我概括第十条链接的主要内容', 9],
  ] as const) {
    assert.deepEqual(parseLinkRequest(q), { kind: 'source', index, question: q });
  }
  assert.deepEqual(parseLinkRequest('帮我读第一条和第二条链接'), { kind: 'ambiguous' });
});

test('news provenance, ordinary ordinal choices and descriptions stay with existing routes', () => {
  for (const phrase of [
    '刚才的出处是什么？', '这条新闻的链接在哪？', '刚才第二条新闻的出处是什么？', '列出刚才的出处',
    '你觉得怎么阅读网页比较快？', '把清单的第二条读给我听', '选第一份测试单', '读一下第一个字，出处怎么念？',
    '读我书架上的第二篇散文', '我们再聊聊网址是什么', '明天把 report.pdf 发给我', '回信到 me@example.com',
    '查一下发布日期，把官网列为第一条出处', '查一下星系的来源 site:nasa.gov', '别打开第二条链接', '第一个链接后面还有第二个', '安排我阅读链接后完成第二条任务',
  ]) assert.equal(parseLinkRequest(phrase), undefined, phrase);
});

test('unsupported or invalid explicit URLs reach the fetch policy unchanged', () => {
  for (const url of ['ftp://example.org/file', 'file:///tmp/example', 'http://', 'http://127.0.0.1/data', 'https://[::1]/']) {
    const r = parseLinkRequest(url);
    assert.equal(r?.kind === 'url' && r.url, url);
  }
});
