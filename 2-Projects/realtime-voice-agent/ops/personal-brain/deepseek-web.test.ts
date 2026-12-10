import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import {test} from 'node:test';
import {fetchOfficial, publicSiteQuery, publicWebUrl, searchOfficial} from './deepseek-web.ts';

const testKey = 'offline-test-fixture';
const publicRecord = {address: '93.184.215.14', family: 4};

test('HTTP(S) public names keep paths and ordinary parameters, remove fragments, normalize explicit default ports', () => {
  assert.equal(publicWebUrl('https://API.DeepSeek.com:443/v1?q=x&page=2#hidden'), 'https://api.deepseek.com/v1?q=x&page=2');
  assert.equal(publicWebUrl('http://www.bbc.co.uk.:80/'), 'http://www.bbc.co.uk/');
  assert.equal(publicWebUrl('https://中国政府网.政务.cn/政策'), new URL('https://中国政府网.政务.cn/政策').href);
  for (const input of ['http://localhost', 'http://intranet', 'http://a.local.', 'http://a.internal', 'http://a.home.arpa',
    'http://100.64.0.1', 'http://8.8.8.8', 'http://[::1]', 'http://[2606:4700:4700::1111]', 'http://2130706433',
    'http://0177.0.0.01', 'http://0x7f.1', 'https://example.org:8443', 'http://example.org:443', 'ftp://example.org/a',
    '//example.org/a', 'https:///example.org', 'https://a..com', 'https://u:p@example.org', 'https://@example.org',
    'https://a.com/\n', 'https://a.com\\foo', 'https://a.com/?AccessToken=test', 'https://a.com/?%61pi%5Fkey=example',
    'https://a.com/?X-Amz-Signature=example', 'https://a.com/?next=https%3A%2F%2Fa.com%2F%3Ftoken%3Dexample',
    'https://a.com/?code=example', 'https://a.com/?jsessionid=example', 'https://a.com/' + 'x'.repeat(8192)]) {
    assert.equal(publicWebUrl(input), undefined, input);
  }
});

test('Search sends original grammar and only the documented public request; response values remain attributable', async (t) => {
  const query = '"精确  匹配" site:deepseek.com OR site:github.com -"old note" lang:zh after:2026-01-01';
  const row = {title: 'API news', url: 'https://docs.deepseek.com/post#x', summary: '来源的摘要', snippet: '短摘', content: '来源的正文', rerank_score: 0, date: '2026-01-09T04:32:00+00:00'};
  const stub = t.mock.method(globalThis, 'fetch', async (endpoint: string, init: RequestInit) => {
    assert.equal(endpoint, 'https://api.deepseek.com/v1/tools/search');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {'content-type': 'application/json', authorization: `Bearer ${testKey}`});
    assert.deepEqual(JSON.parse(String(init.body)), {query, count: 5, need_content: true});
    return Response.json({results: [null, {title: 'unsourced'}, {...row, url: 'https://private.local/info'}, row,
      {...row, url: row.url.replace('#x', '#again')}, {url: 'https://sina.com.cn/b', snippet: '真实短摘', rerank_score: '2.2', date: '0'}]});
  });
  assert.deepEqual(await searchOfficial(query, testKey), [
    {title: row.title, url: 'https://docs.deepseek.com/post', summary: row.summary, content: row.content, score: 0, date: row.date},
    {title: '', url: 'https://sina.com.cn/b', summary: '真实短摘', content: '', score: null, date: null},
  ]);
  assert.equal(stub.mock.callCount(), 1);
});

test('Unicode limit accepts 128 astral characters and rejects larger/blank queries before any paid request', async (t) => {
  const stub = t.mock.method(globalThis, 'fetch', async () => Response.json({results: []}));
  assert.deepEqual(await searchOfficial('🧭'.repeat(128), testKey), []);
  for (const q of ['', '   ', '🧭'.repeat(129)]) await assert.rejects(searchOfficial(q, testKey), /deepseek_web_query/);
  await assert.rejects(searchOfficial('news', ''), /deepseek_web_key/);
  assert.equal(stub.mock.callCount(), 1);
});

test('named official documentation uses the original question and verifies the publisher before citing', async (t) => {
  const official = {url:'https://api-docs.deepseek.com/zh-cn/guides/search/', content:'官方原文'};
  const mirror = {url:'https://api-docs.deepseek.com.example.org/reprint', content:'转载正文'};
  let results = [mirror, official];
  const sent: {query: string; ori_question?: string}[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({results});
  });
  const q = '每次最多返回多少条？优先查 DeepSeek 官方文档。';
  assert.deepEqual((await searchOfficial(q, testKey)).map(x => x.url), [official.url]);
  assert.deepEqual(sent, [{query:'每次最多返回多少条 site:api-docs.deepseek.com', ori_question:q, count:5, need_content:true}]);

  for (const spoken of [
    '搜索最多几条优先查深度求索官方文档',
    '深入求索官方的网页抓取接口会返回什么格式的正文请给我原文出处',
  ]) {
    sent.length = 0;
    assert.deepEqual((await searchOfficial(spoken, testKey)).map(x => x.url), [official.url]);
    assert.ok(sent[0].query.endsWith(' site:api-docs.deepseek.com'));
    assert.equal(sent[0].ori_question, spoken);
  }

  results = [mirror];
  sent.length = 0;
  assert.deepEqual(await searchOfficial(q.replace('优先查','只查'), testKey), []);
  assert.equal(sent.length, 1);
  sent.length = 0;
  assert.deepEqual((await searchOfficial(q, testKey)).map(x => x.url), [mirror.url]);
  assert.deepEqual(sent.map(x => x.query), ['每次最多返回多少条 site:api-docs.deepseek.com', q]);

  for (const ordinary of ['用 DeepSeek 查 Python 官方文档', '评价 DeepSeek 官方文档的排版', '不要只看 DeepSeek 官方文档', 'site:python.org 参考资料']) {
    sent.length = 0;
    assert.deepEqual((await searchOfficial(ordinary, testKey)).map(x => x.url), [mirror.url]);
    assert.deepEqual(sent.map(x => x.query), [ordinary]);
  }
});

test('Search clips long fields, excludes untrusted metadata and caps usable rows', async (t) => {
  const long = '界'.repeat(30000);
  const results = Array.from({length: 12}, (_, i) => ({title: long, content: long, summary: long, url: `https://www.deepseek.com/${i}`, extra: 'ignored', rerank_score: 3, date: null}));
  t.mock.method(globalThis, 'fetch', async () => Response.json({results}));
  const list = await searchOfficial('news', testKey);
  assert.equal(list.length, 5);
  assert.deepEqual(list[0], {title: '界'.repeat(300), url: results[0].url, summary: '界'.repeat(1600), content: '界'.repeat(6000), score: 3, date: null});
});

test('Fetch sends only the validated page link to the official raw endpoint and returns real bounded Markdown', async (t) => {
  t.mock.method(dns, 'lookup', async (host: string, options: unknown) => {
    assert.equal(host, 'www.deepseek.com');
    assert.deepEqual(options, {all: true});
    return [publicRecord, {address: '2606:4700:4700::1111', family: 6}];
  });
  const stub = t.mock.method(globalThis, 'fetch', async (endpoint: string, init: RequestInit) => {
    assert.equal(endpoint, 'https://api.deepseek.com/v1/tools/fetch');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(String(init.body)), {url: 'https://www.deepseek.com/page?id=3'});
    return Response.json({title: '', content: '# Markdown\n\n' + 'x'.repeat(30000)});
  });
  const page = await fetchOfficial('https://www.deepseek.com/page?id=3#withheld', testKey);
  assert.deepEqual(page, {title: '', content: ('# Markdown\n\n' + 'x'.repeat(30000)).slice(0, 20000)});
  assert.equal(stub.mock.callCount(), 1);
});

test('invalid URL, failed DNS, empty resolution and private/special A or AAAA records stop before the provider', async (t) => {
  const stub = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected provider call'); });
  let records: {family: number; address: string}[] = [];
  const lookup = t.mock.method(dns, 'lookup', async () => records);
  await assert.rejects(fetchOfficial('https://router.lan/page', testKey), /deepseek_web_url/);
  assert.equal(lookup.mock.callCount(), 0);
  await assert.rejects(fetchOfficial('https://www.deepseek.com/page', testKey), /deepseek_web_url/);
  for (const ip of ['10.2.3.4','172.16.1.1','169.254.1.1','100.64.0.1','192.168.1.1','127.0.0.1','198.18.0.1','224.1.2.3','::1','::ffff:127.0.0.1','fe80::1','fd00::1','2001:db8::1','2002:7f00:0001::1']) {
    records = [publicRecord, {address: ip, family: ip.includes(':') ? 6 : 4}];
    await assert.rejects(fetchOfficial('https://www.deepseek.com/page', testKey), /deepseek_web_url/, ip);
  }
  lookup.mock.mockImplementation(async () => { throw new Error('sensitive DNS details'); });
  await assert.rejects(fetchOfficial('https://www.deepseek.com/page', testKey), /^Error: deepseek_web_unavailable$/);
  assert.equal(stub.mock.callCount(), 0);
});

test('manual redirect response, API failure, malformed JSON, missing results, empty page and oversized JSON are distinct failures', async (t) => {
  t.mock.method(dns, 'lookup', async () => [publicRecord]);
  let reply: Response;
  const stub = t.mock.method(globalThis, 'fetch', async () => reply);
  reply = new Response('withheld', {status: 302, headers: {Location: 'https://other.example/path'}});
  await assert.rejects(searchOfficial('q', testKey), /deepseek_web_http_302/);
  reply = new Response('withheld', {status: 402});
  await assert.rejects(searchOfficial('q', testKey), /^Error: deepseek_web_http_402$/);
  reply = new Response('not json sensitive');
  await assert.rejects(searchOfficial('q', testKey), /^Error: deepseek_web_body$/);
  reply = Response.json({});
  await assert.rejects(searchOfficial('q', testKey), /deepseek_web_results/);
  reply = Response.json({title: 'looks successful', content: ' '});
  await assert.rejects(fetchOfficial('https://www.deepseek.com/', testKey), /deepseek_web_content/);
  for (const headers of [{}, {'content-length': '9999999'}]) {
    let cancelled = false;
    reply = new Response(new ReadableStream({start(c) { c.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)); }, cancel() { cancelled = true; }}), {headers: headers as HeadersInit});
    await assert.rejects(searchOfficial('q', testKey), /deepseek_web_body/);
    assert.equal(cancelled, true);
  }
  assert.equal(stub.mock.callCount(), 7);
});

test('abort before dispatch and during stalled DNS never releases a late request', {timeout: 2000}, async (t) => {
  let resolved!: (rows: typeof publicRecord[]) => void;
  const lookup = t.mock.method(dns, 'lookup', () => new Promise((resolve) => { resolved = resolve; }));
  const stub = t.mock.method(globalThis, 'fetch', async () => Response.json({title: 'late', content: 'late'}));
  await assert.rejects(fetchOfficial('https://www.deepseek.com/', testKey, AbortSignal.abort('private reason')), {name:'AbortError'});
  assert.equal(lookup.mock.callCount(), 0);
  const abort = new AbortController();
  const pending = fetchOfficial('https://www.deepseek.com/', testKey, abort.signal);
  abort.abort('private reason');
  await assert.rejects(pending, {name:'AbortError', message:'DeepSeek web request interrupted'});
  resolved([publicRecord]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(stub.mock.callCount(), 0);
});

test('interruption while waiting for headers releases caller even for a stalled fetch and cancels a late response', {timeout: 2000}, async (t) => {
  let deliver!: (r: Response) => void;
  let upstreamSignal: AbortSignal | null | undefined;
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    upstreamSignal = init.signal;
    return new Promise<Response>(resolve => { deliver = resolve; });
  });
  const controller = new AbortController();
  const pending = searchOfficial('q', testKey, controller.signal);
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
  assert.ok(upstreamSignal?.aborted);
  deliver(new Response(new ReadableStream({cancel() { cancelled = true; }})));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(cancelled);
});

test('interruption while reading the body cancels the source stream', {timeout: 2000}, async (t) => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({cancel() { cancelled = true; }})));
  const controller = new AbortController();
  const pending = searchOfficial('q', testKey, controller.signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
  assert.equal(cancelled, true);
});

test('only standalone public site selectors exempt www. from the private query guard', async () => {
  for (const text of ['site:www.python.org', 'release site:www.python.org OR site:docs.python.org -site:www.example.com',
    '"release  notes" site:python.org -site:www.example.com']) assert.equal(publicSiteQuery(text), text);
  for (const end of ['。','？','?','.']) assert.equal(publicSiteQuery('查询 site:www.python.org'+end),'查询 site:www.python.org');
  assert.equal(publicSiteQuery('查询 site:www.例子。中国。'),'查询 site:www.例子。中国');
  for (const text of ['www.python.org', '"release site:www.python.org"', 'language:site:www.python.org',
    'site:www.python.org/private', 'site:www.python.org:443', 'site:www.python.org?x=1', 'site:www.python.org#x',
    'site:https://www.python.org', 'site:localhost', 'site:www.printer.local', '-site:foo.internal',
    'site:127.0.0.1', 'site:[::1]', 'site:user@www.python.org', 'site:', 'site:www.python.org??']) assert.throws(()=>publicSiteQuery(text), /private_query/, text);
});
