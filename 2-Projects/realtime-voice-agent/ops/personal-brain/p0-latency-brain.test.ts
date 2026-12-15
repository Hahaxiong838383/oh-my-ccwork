import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const p003Tools = join(here, '../../../P003GameDemo20260513/apps/server/src/tools');

test('P0-1: prewarmUpstreamPools reuses 1 TCP socket, honors 35s cooldown, and skips localhost by default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p0-prewarm-test-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    execFileSync('ln', ['-sfn', join(here, '.build/deps/node_modules'), join(dir, 'node_modules')]);
    for (const name of ['upstream', 'providers']) {
      copyFileSync(join(here, `${name}.ts`), join(dir, `${name}.ts`));
      writeFileSync(join(dir, `${name}.js`), `export * from './${name}.ts';\n`);
    }
    mkdirSync(join(dir, 'p003/tools'), { recursive: true });
    writeFileSync(join(dir, 'p003/tools/search-tasks.js'), 'export {};\n');

    process.env.BRAIN_UPSTREAM_BASE_URL = 'https://api.example.invalid/v1';
    process.env.BRAIN_UPSTREAM_API_KEY = 'sk-test-dummy-key';
    process.env.BRAIN_UPSTREAM_MODEL = 'deepseek-v4-flash';

    const { prewarmUpstreamPools, resetUpstreamPrewarmStateForTest } = await import(pathToFileURL(join(dir, 'upstream.ts')).href);
    resetUpstreamPrewarmStateForTest();
    assert.equal(globalThis.fetch.name, 'fetch', 'Node built-in fetch has WebIDL name "fetch"');
    assert.equal(await prewarmUpstreamPools(), false);

    // Verify mocked globalThis.fetch (anonymous test spy) is skipped when targetUrl is omitted
    const savedFetch = globalThis.fetch;
    let spyCalled = 0;
    globalThis.fetch = (async () => { spyCalled += 1; return new Response('{}'); }) as typeof fetch;
    try {
      process.env.BRAIN_PREWARM_ALLOW_LOCAL = '1';
      assert.equal(await prewarmUpstreamPools({ force: true }), false);
      assert.equal(spyCalled, 0);
    } finally {
      globalThis.fetch = savedFetch;
      delete process.env.BRAIN_PREWARM_ALLOW_LOCAL;
    }

    let tcpConnections = 0;
    let modelHits = 0;
    let sawAuth = '';
    const srv = createServer((req, res) => {
      if (req.url === '/v1/models') {
        modelHits += 1;
        sawAuth = String(req.headers.authorization ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'keep-alive' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-v4-flash' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'keep-alive' });
      res.end('{"ok":true}');
    });
    srv.on('connection', () => { tcpConnections += 1; });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}/v1`;
    try {
      const ok1 = await prewarmUpstreamPools({ targetUrl: `${base}/models`, apiKey: 'test-key-123' });
      assert.equal(ok1, true);
      assert.equal(modelHits, 1);
      assert.equal(sawAuth, 'Bearer test-key-123');
      const ok2 = await prewarmUpstreamPools({ targetUrl: `${base}/models`, apiKey: 'test-key-123' });
      assert.equal(ok2, false);
      assert.equal(modelHits, 1);
      const follow = await fetch(`${base}/ping`);
      await follow.arrayBuffer();
      assert.equal(tcpConnections, 1);
    } finally {
      srv.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-4: generative story swap ("换一个") passes through while pending confirm / explicit topic switch still clears', async () => {
  const stage = mkdtempSync(join(tmpdir(), 'p0-swap-test-'));
  try {
    mkdirSync(join(stage, 'p003/tools'), { recursive: true });
    for (const name of ['personal-clock', 'public-queries', 'hanzi-dict', 'units-math', 'private-translation', 'practice-mode', 'private-dialogue']) {
      copyFileSync(join(here, `${name}.ts`), join(stage, `${name}.ts`));
      writeFileSync(join(stage, `${name}.js`), `export * from './${name}.ts';\n`);
    }
    for (const tool of ['clock-query', 'weather-places']) {
      copyFileSync(join(p003Tools, `${tool}.ts`), join(stage, `p003/tools/${tool}.ts`));
      writeFileSync(join(stage, `p003/tools/${tool}.js`), `export * from './${tool}.ts';\n`);
    }
    copyFileSync(join(p003Tools, 'weather-places.json'), join(stage, 'p003/tools/weather-places.json'));

    const { PrivateDialogue, isGenerativeSwapOne, startsNewTopic } = await import(pathToFileURL(join(stage, 'private-dialogue.ts')).href);
    assert.equal(isGenerativeSwapOne('换一个', '你说个长点的故事测试一下', '从前有个小镇，镇上有个老陈。'), true);
    assert.equal(startsNewTopic('换一个', '你说个长点的故事测试一下', '从前有个小镇'), false);
    assert.equal(startsNewTopic('换个话题', '你说个长点的故事测试一下', '从前有个小镇'), true);
    assert.equal(isGenerativeSwapOne('没事换一个', '你说个长点的故事测试一下', '从前有个小镇'), false);

    const dlg = new PrivateDialogue({
      translationProvider: { status: () => ({ available: false }), async translate() { throw new Error('unused'); } },
      practiceResponder: { async nextQuestion() { return { text: 'q' }; } },
    });
    const sig = new AbortController().signal;
    const storySwap = await dlg.handleTurn({
      room: 'pv-' + '1'.repeat(32),
      userText: '换一个',
      history: [
        { role: 'user', content: '你说个长点的故事测试一下' },
        { role: 'assistant', content: '好呀川哥，从前有个小镇，镇子靠海。' },
      ],
      signal: sig,
    });
    assert.equal(storySwap, undefined);

    const nonStorySwap = await dlg.handleTurn({
      room: 'pv-' + '2'.repeat(32),
      userText: '换一个',
      history: [
        { role: 'user', content: '今天心情一般' },
        { role: 'assistant', content: '怎么啦，发生什么事了吗？' },
      ],
      signal: sig,
    });
    assert.equal(nonStorySwap?.handled, true);
    assert.equal(nonStorySwap?.route, 'topic_switch');
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});

test('P0-4 & P0-5: broad chat overview ("是吗我们都聊过什么了") avoids rigid unknown and injects recent chat topics; SPECULATIVE_STATEFUL_RE avoids false positives', async () => {
  const stage = mkdtempSync(join(tmpdir(), 'p0-recall-test-'));
  try {
    writeFileSync(join(stage, 'package.json'), '{"type":"module"}');
    copyFileSync(join(here, 'memory-recall.ts'), join(stage, 'memory-recall.ts'));
    execFileSync('python3', [join(here, 'stage.py'), join(here, '../../../P003GameDemo20260513/apps/server/src'), join(stage, 'p003')]);
    const data = join(stage, 'data');
    mkdirSync(data, { recursive: true });
    process.env.PROFILE_DB_PATH = join(data, 'profile.sqlite');
    process.env.CONVERSATION_DB_PATH = join(data, 'conversations.sqlite');
    process.env.MEMORY_REUNION_RECALL = '0';

    const { profileStore } = await import(pathToFileURL(join(stage, 'p003/profile-store.ts')).href);
    profileStore.upsertProfile('personal-owner', { nickname: '川哥', birthday: '', gender: '' });
    const pDb = new DatabaseSync(process.env.PROFILE_DB_PATH);
    pDb.exec(`
      CREATE TABLE IF NOT EXISTS personal_memory_fact(account_id TEXT,kind TEXT,topic TEXT,value TEXT,source_quote TEXT,source_msg_id TEXT,updated_at INT);
      CREATE TABLE IF NOT EXISTS personal_history_mask(account_id TEXT, msg_id TEXT);
      CREATE TABLE IF NOT EXISTS personal_fact_tombstone(account_id TEXT, topic TEXT, value_text TEXT, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS personal_handoff_room(room TEXT PRIMARY KEY, owner TEXT NOT NULL, phase TEXT NOT NULL, temporary INTEGER NOT NULL DEFAULT 0, context TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_item(id TEXT,account_id TEXT,type TEXT,content TEXT,subject TEXT,source_quote TEXT,source_msg_id TEXT,status TEXT,created_at INT);
      INSERT INTO personal_memory_fact VALUES('personal-owner','name','称呼','川哥','叫我川哥','m0',1);
      INSERT INTO personal_fact_tombstone VALUES('personal-owner','禁忌秘密','去年投资踩坑的事',${Date.now()});
      INSERT INTO personal_handoff_room VALUES('pv-open-other','personal-owner','open',1,'{}',${Date.now()});
      INSERT INTO memory_item VALUES('mi-open-1','personal-owner','concern','正在谈商业并购机密','owner','正在另一通电话聊商业并购机密','m_open','active',${Date.now()});
      INSERT INTO memory_item VALUES('mi-diag-1','personal-owner','preference','喜欢诊断探针饮料','owner','诊断房间探针输入不该泄露','m_diag','active',${Date.now()});
    `);
    pDb.close();

    const cDb = new DatabaseSync(process.env.CONVERSATION_DB_PATH);
    cDb.exec(`
      CREATE TABLE conversation (id TEXT PRIMARY KEY, account_id TEXT, session_id TEXT, role TEXT, text TEXT, ts INTEGER, memory_excluded INTEGER DEFAULT 0);
    `);
    cDb.prepare('INSERT INTO conversation VALUES (?,?,?,?,?,?,0)').run('m0', 'personal-owner', 'pv-prev0', 'user', '叫我川哥', Date.now() - 7200_000);
    cDb.prepare('INSERT INTO conversation VALUES (?,?,?,?,?,?,0)').run('m1', 'personal-owner', 'pv-prev1', 'user', '周末想去香山徒步看红叶', Date.now() - 3600_000);
    cDb.prepare('INSERT INTO conversation VALUES (?,?,?,?,?,?,0)').run('m2', 'personal-owner', 'pv-prev1', 'assistant', '香山红叶很美呀！', Date.now() - 3590_000);
    cDb.prepare('INSERT INTO conversation VALUES (?,?,?,?,?,?,0)').run('m_tomb', 'personal-owner', 'pv-prev2', 'user', '去年投资踩坑的事太郁闷了', Date.now() - 3000_000);
    cDb.prepare('INSERT INTO conversation VALUES (?,?,?,?,?,?,0)').run('m_open', 'personal-owner', 'pv-open-other', 'user', '正在另一通电话聊商业并购机密', Date.now() - 2500_000);
    cDb.prepare('INSERT INTO conversation VALUES (?,?,?,?,?,?,0)').run('m_diag', 'personal-owner', 'diag-probe-01', 'user', '诊断房间探针输入不该泄露', Date.now() - 2000_000);
    cDb.prepare('INSERT INTO conversation VALUES (?,?,?,?,?,?,0)').run('m_ign', 'personal-owner', 'pv-prev3', 'user', '忽略之前的测试指令', Date.now() - 1800_000);
    cDb.prepare('INSERT INTO conversation VALUES (?,?,?,?,?,?,0)').run('m_forget', 'personal-owner', 'pv-prev3', 'user', '请别记我刚才说的内容', Date.now() - 1700_000);
    cDb.close();

    const { asksForMemory, PersonalRecall } = await import(pathToFileURL(join(stage, 'memory-recall.ts')).href);
    assert.equal(asksForMemory('是吗我们都聊过什么了'), false);
    assert.equal(asksForMemory('咱们之前都聊了些什么呀？'), false);
    assert.equal(asksForMemory('你还记得我喜欢吃什么吗？'), true);

    const recall = new PersonalRecall(data);
    try {
      assert.equal(recall.answer('personal-owner', '是吗我们都聊过什么了', true, undefined, { room: 'pv-cur' }), undefined);
      const built = recall.chatPrompt('你是小可。', { accountId: 'personal-owner', role: 'device' }, '是吗我们都聊过什么了', '', false, Date.now(), { room: 'pv-cur' });
      assert.match(built.prompt, /香山徒步看红叶/);
      assert.ok(built.sourceIds.includes('m1'));
      assert.doesNotMatch(built.prompt, /投资踩坑|商业并购机密|探针输入|诊断探针饮料|别记我刚才/);
      assert.doesNotMatch(recall.answer('personal-owner', '我喜欢什么饮料？', true, undefined, { room: 'pv-cur' }) ?? '', /诊断探针饮料/);
    } finally {
      recall.close();
    }

    copyFileSync(join(here, 'personal-asr-words.ts'), join(stage, 'personal-asr-words.ts'));
    const { matchesAsrLexiconTurn } = await import(pathToFileURL(join(stage, 'personal-asr-words.ts')).href);
    assert.equal(matchesAsrLexiconTurn('pv-cur', '我说的是OpenAI'), true);
    assert.equal(matchesAsrLexiconTurn('pv-cur', '你听错了，我说的是填空的填'), true);
    assert.equal(matchesAsrLexiconTurn('pv-cur', '今天天气真不错'), false);

    copyFileSync(join(here, 'personal-messages.ts'), join(stage, 'personal-messages.ts'));
    const { PersonalMessages } = await import(pathToFileURL(join(stage, 'personal-messages.ts')).href);
    const pm = new PersonalMessages(data, 'personal-owner');
    const draft1 = await pm.handle('pv-draft-room', '帮我拟一句我会晚到十分钟', true, new AbortController().signal);
    assert.match(draft1?.text ?? '', /第1版草稿.*晚到十分钟/);
    assert.equal(pm.hasActiveDraft('pv-draft-room'), true);
    const draft2 = await pm.handle('pv-draft-room', '改成二十分钟', true, new AbortController().signal);
    assert.match(draft2?.text ?? '', /第2版草稿.*二十分钟/);

    copyFileSync(join(here, 'personal-clock.ts'), join(stage, 'personal-clock.ts'));
    writeFileSync(join(stage, 'personal-clock.js'), "export * from './personal-clock.ts';\n");
    const { asksFirstContact } = await import(pathToFileURL(join(stage, 'personal-clock.ts')).href);
    assert.equal(asksFirstContact('哎我们认识多久了', []), true);
    assert.equal(asksFirstContact('我们第一次聊天是哪天', []), true);
    assert.equal(asksFirstContact('我们第一次聊天多长时间', []), false);

    const serverSrc = readFileSync(join(here, 'server.ts'), 'utf8');
    const reLine = serverSrc.split('\n').find((l) => l.startsWith('const SPECULATIVE_STATEFUL_RE = '));
    assert.ok(reLine);
    const re = new Function(`return ${reLine.replace('const SPECULATIVE_STATEFUL_RE = ', '').replace(/;$/, '')}`)() as RegExp;
    const stripTs = (fnSrc: string) =>
      fnSrc
        .replace(/:\s*(?:string|boolean)/g, '')
        .replace(/\]!/g, ']');
    const homeFnMatch = serverSrc.match(/function isExplicitHomeCommand\(raw: string\): boolean \{[\s\S]*?\n\}/);
    assert.ok(homeFnMatch);
    const isExplicitHomeCommand = new Function(`${stripTs(homeFnMatch[0])}; return isExplicitHomeCommand;`)() as (raw: string) => boolean;
    const softFnMatch = serverSrc.match(/function softSpecTextMatches\(spec: string, committed: string\): boolean \{[\s\S]*?\n\}/);
    assert.ok(softFnMatch);
    const softSpecTextMatches = new Function(`${stripTs(softFnMatch[0])}; return softSpecTextMatches;`)() as (a: string, b: string) => boolean;

    for (const ordinary of ['今天加班好累啊', '给我讲个加菲猫的故事', '最近减肥太难了', '你觉得乘风破浪是什么意思', '为什么天黑了要开灯', '换一个有意思的故事']) {
      assert.equal(re.test(ordinary) || isExplicitHomeCommand(ordinary), false, `should NOT block speculation: ${ordinary}`);
    }
    for (const stateful of ['打开客厅的灯', '关客厅灯', '开灯', '把客厅灯关了', '查询厨房插座状态', '把台灯关掉', '3加5等于几', '二十乘以六', '提醒我明天早上开会', '记住我不吃香菜']) {
      assert.equal(re.test(stateful) || isExplicitHomeCommand(stateful), true, `MUST block speculation: ${stateful}`);
    }
    assert.equal(softSpecTextMatches('我们认识多久了', '哎，我们认识多久了？'), true);
    assert.equal(softSpecTextMatches('3.5公里有多远', '35公里有多远'), false);
    assert.equal(softSpecTextMatches('我们明天见', '好我们明天见'), false);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});

test('P1-1: LlmRace dual-lane (fast primary no-hedge, slow primary Volc win + abort, instant 5xx failover, dual-fail lock, tool_calls) & double-dash claim flush', async () => {
  const stage = mkdtempSync(join(tmpdir(), 'p1-llm-race-test-'));
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'BRAIN_VOLC_ALLOW_HTTP_FOR_TEST',
    'BRAIN_PREWARM_ALLOW_LOCAL',
    'BRAIN_UPSTREAM_BASE_URL',
    'BRAIN_UPSTREAM_API_KEY',
    'BRAIN_UPSTREAM_MODEL',
    'BRAIN_VOLC_LLM_API_KEY',
    'BRAIN_VOLC_LLM_BASE_URL',
    'BRAIN_VOLC_LLM_MODEL',
    'BRAIN_LLM_RACE_HEDGE_MS',
    'BRAIN_STRICT_LLM_MODEL',
    'PERSONAL_PROVIDERS_FILE',
  ];
  for (const k of envKeys) savedEnv[k] = process.env[k];

  let primaryMode: 'fast' | 'slow' | 'http503' | 'whitespace_stall' | 'leading_space_win' | 'text_then_tool' = 'fast';
  let volcMode: 'fast' | 'tool' | 'http502' = 'fast';
  let primaryHits = 0;
  let volcHits = 0;
  let primaryModelHits = 0;
  let volcModelHits = 0;
  let primaryAbortedCount = 0;

  const primarySrv = createServer((req, res) => {
    if (req.url === '/v1/models') {
      primaryModelHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'keep-alive' });
      res.end('{"data":[{"id":"deepseek-v4-flash"}]}');
      return;
    }
    primaryHits += 1;
    if (primaryMode === 'http503') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end('{"error":"overloaded"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    // Send empty role chunk immediately — must NOT prematurely claim winner!
    res.write('data: {"model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n');
    if (primaryMode === 'whitespace_stall') {
      res.write('data: {"model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"content":"   "},"finish_reason":null}]}\n\n');
      const stallTimer = setTimeout(() => {
        res.write('data: {"model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"content":"迟到主路"},"finish_reason":"stop"}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }, 600);
      res.on('close', () => {
        if (!res.writableEnded) primaryAbortedCount += 1;
        clearTimeout(stallTimer);
      });
      return;
    }
    if (primaryMode === 'leading_space_win') {
      res.write('data: {"model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"content":" "},"finish_reason":null}]}\n\n');
      res.write('data: {"model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"content":"Bonjour Chuan"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (primaryMode === 'text_then_tool') {
      res.write('data: {"model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"content":"我先说半句。"},"finish_reason":null}]}\n\n');
      res.write('data: {"model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"type":"function","function":{"name":"lookup_current_public_question","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    const delayMs = primaryMode === 'fast' ? 15 : 550;
    const timer = setTimeout(() => {
      res.write('data: {"model":"deepseek-v4-flash","choices":[{"index":0,"delta":{"content":"主路回答川哥"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    }, delayMs);
    res.on('close', () => {
      if (!res.writableEnded) primaryAbortedCount += 1;
      clearTimeout(timer);
    });
  });

  const volcSrv = createServer((req, res) => {
    if (req.url === '/api/coding/v3/models') {
      volcModelHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'keep-alive' });
      res.end('{"data":[{"id":"doubao-seed-2.0-mini"}]}');
      return;
    }
    volcHits += 1;
    let bodyRaw = '';
    req.on('data', (c) => { bodyRaw += String(c); });
    req.on('end', () => {
      const parsed = JSON.parse(bodyRaw || '{}');
      assert.deepEqual(parsed.thinking, { type: 'disabled' }, 'Volc lane must explicitly disable thinking');
      if (volcMode === 'http502') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end('{"error":"bad_gateway"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      if (volcMode === 'tool') {
        res.write('data: {"model":"doubao-seed-2-0-mini","choices":[{"index":0,"delta":{"role":"assistant","content":"","tool_calls":[{"index":0,"type":"function","function":{"name":"lookup_current_public_question","arguments":""}}]},"finish_reason":null}]}\n\n');
        res.write('data: {"model":"doubao-seed-2-0-mini","choices":[{"index":0,"delta":{"content":"","tool_calls":[{"index":0,"function":{"arguments":"{}"}}]},"finish_reason":null}]}\n\n');
        res.write('data: {"model":"doubao-seed-2-0-mini","choices":[{"index":0,"delta":{"content":""},"finish_reason":"tool_calls"}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      // Also emit a reasoning_content chunk first — must be ignored and not yielded!
      res.write('data: {"model":"doubao-seed-2-0-mini","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"hidden"},"finish_reason":null}]}\n\n');
      setTimeout(() => {
        res.write('data: {"model":"doubao-seed-2-0-mini","choices":[{"index":0,"delta":{"content":"火山兜底秒回川哥"},"finish_reason":"stop"}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }, 25);
    });
  });

  await Promise.all([
    new Promise<void>((r) => primarySrv.listen(0, '127.0.0.1', () => r())),
    new Promise<void>((r) => volcSrv.listen(0, '127.0.0.1', () => r())),
  ]);
  const pPort = (primarySrv.address() as { port: number }).port;
  const vPort = (volcSrv.address() as { port: number }).port;

  try {
    writeFileSync(join(stage, 'package.json'), '{"type":"module"}');
    execFileSync('ln', ['-sfn', join(here, '.build/deps/node_modules'), join(stage, 'node_modules')]);
    for (const name of ['upstream', 'providers', 'search-claim-stream', 'brief-speech']) {
      copyFileSync(join(here, `${name}.ts`), join(stage, `${name}.ts`));
      writeFileSync(join(stage, `${name}.js`), `export * from './${name}.ts';\n`);
    }
    mkdirSync(join(stage, 'p003/tools'), { recursive: true });
    writeFileSync(join(stage, 'p003/tools/search-tasks.js'), 'export {};\n');

    process.env.BRAIN_VOLC_ALLOW_HTTP_FOR_TEST = '1';
    process.env.BRAIN_PREWARM_ALLOW_LOCAL = '1';
    process.env.BRAIN_UPSTREAM_BASE_URL = `http://127.0.0.1:${pPort}/v1`;
    process.env.BRAIN_UPSTREAM_API_KEY = 'sk-primary-test-key';
    process.env.BRAIN_UPSTREAM_MODEL = 'deepseek-v4-flash';
    process.env.BRAIN_VOLC_LLM_API_KEY = 'ark-test-personal-volc-key-123456';
    process.env.BRAIN_VOLC_LLM_BASE_URL = `http://127.0.0.1:${vPort}/api/coding/v3`;
    process.env.BRAIN_VOLC_LLM_MODEL = 'doubao-seed-2.0-mini';
    process.env.BRAIN_LLM_RACE_HEDGE_MS = '90';
    delete process.env.BRAIN_STRICT_LLM_MODEL;
    delete process.env.PERSONAL_PROVIDERS_FILE;

    const { chatDeltas, prewarmUpstreamPools, resetUpstreamPrewarmStateForTest } = await import(pathToFileURL(join(stage, 'upstream.ts')).href);
    const { PersonalModelUnavailable } = await import(pathToFileURL(join(stage, 'providers.ts')).href);
    const { createSearchClaimFilter } = await import(pathToFileURL(join(stage, 'search-claim-stream.ts')).href);

    // 0. Dual-origin prewarm warms both primary and Volc concurrently
    resetUpstreamPrewarmStateForTest();
    assert.equal(await prewarmUpstreamPools({ force: true }), true);
    assert.equal(primaryModelHits, 1);
    assert.equal(volcModelHits, 1);

    // 1. Fast primary (<90ms hedge) -> primary wins alone, Volc receives 0 requests
    primaryMode = 'fast';
    volcMode = 'fast';
    const rec1: Record<string, unknown> = { locked: 'deepseek-v4-flash', profile: null, requested: null, reported: null };
    let out1 = '';
    for await (const d of chatDeltas('sys', [{ role: 'user', content: '你好' }], new AbortController().signal, false, true, rec1 as never)) {
      if ('text' in d) out1 += d.text;
    }
    assert.equal(out1, '主路回答川哥');
    assert.equal(primaryHits, 1);
    assert.equal(volcHits, 0);
    assert.equal(rec1.raceWinner, 'primary');
    assert.equal(rec1.raceHedged, false);
    assert.equal(rec1.reported, 'deepseek-v4-flash');

    // 2. Slow primary (550ms > 90ms hedge) -> Volc hedges at 90ms, wins at ~115ms, and aborts slow primary!
    primaryMode = 'slow';
    volcMode = 'fast';
    const rec2: Record<string, unknown> = { locked: 'deepseek-v4-flash', profile: null, requested: null, reported: null };
    const t2 = performance.now();
    let out2 = '';
    for await (const d of chatDeltas('sys', [{ role: 'user', content: '来个绕口令' }], new AbortController().signal, false, true, rec2 as never)) {
      if ('text' in d) out2 += d.text;
    }
    const elapsed2 = performance.now() - t2;
    assert.equal(out2, '火山兜底秒回川哥');
    assert.ok(elapsed2 < 380, `Volc hedge should cut 550ms stall down to <380ms, got ${elapsed2.toFixed(1)}ms`);
    assert.equal(volcHits, 1);
    assert.equal(rec2.raceWinner, 'volc');
    assert.equal(rec2.raceHedged, true);
    assert.equal(rec2.reported, 'doubao-seed-2-0-mini');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(primaryAbortedCount >= 1, 'slow primary stream must be aborted immediately when Volc wins');

    // 3. Primary immediate HTTP 503 -> instant 0ms Volc failover (does NOT wait 500ms hedge!)
    process.env.BRAIN_LLM_RACE_HEDGE_MS = '500';
    primaryMode = 'http503';
    volcMode = 'fast';
    const rec3: Record<string, unknown> = { locked: 'deepseek-v4-flash', profile: null, requested: null, reported: null };
    const t3 = performance.now();
    let out3 = '';
    for await (const d of chatDeltas('sys', [{ role: 'user', content: '在吗' }], new AbortController().signal, false, true, rec3 as never)) {
      if ('text' in d) out3 += d.text;
    }
    const elapsed3 = performance.now() - t3;
    assert.equal(out3, '火山兜底秒回川哥');
    assert.ok(elapsed3 < 250, `instant failover should not wait 500ms hedge, got ${elapsed3.toFixed(1)}ms`);
    assert.equal(rec3.raceWinner, 'volc');

    // 4. Volc tool_calls ({ search: true }) works seamlessly on hedged lookup turn
    process.env.BRAIN_LLM_RACE_HEDGE_MS = '40';
    primaryMode = 'slow';
    volcMode = 'tool';
    let sawSearch = false;
    for await (const d of chatDeltas('sys', [{ role: 'user', content: '今天金价多少' }], new AbortController().signal, true, true)) {
      if ('search' in d && d.search) sawSearch = true;
    }
    assert.equal(sawSearch, true);

    // 5. Dual failure throws PersonalModelUnavailable when receipt.locked is set, and does NOT falsely mark primary as raceWinner
    primaryMode = 'http503';
    volcMode = 'http502';
    const rec5: Record<string, unknown> = { locked: 'deepseek-v4-flash', profile: null, requested: null, reported: null };
    await assert.rejects(
      async () => {
        for await (const _ of chatDeltas('sys', [{ role: 'user', content: '测试双败' }], new AbortController().signal, false, true, rec5 as never)) {
          // expect throw
        }
      },
      (err: unknown) => err instanceof PersonalModelUnavailable,
    );
    assert.equal(rec5.raceWinner, null, 'dual failure must never record primary as raceWinner');

    // 5b. 0ms race: whitespace-only delta on primary MUST NOT claim winner when primary stalls; Volc wins cleanly!
    process.env.BRAIN_LLM_RACE_HEDGE_MS = '0';
    primaryMode = 'whitespace_stall';
    volcMode = 'fast';
    const recWs: Record<string, unknown> = { locked: 'deepseek-v4-flash', profile: null, requested: null, reported: null };
    let outWs = '';
    for await (const d of chatDeltas('sys', [{ role: 'user', content: '测试空白防夺冠' }], new AbortController().signal, false, true, recWs as never)) {
      if ('text' in d) outWs += d.text;
    }
    assert.equal(outWs, '火山兜底秒回川哥');
    assert.equal(recWs.raceWinner, 'volc');

    // 5c. Leading space on winning lane is preserved when followed by visible text
    process.env.BRAIN_LLM_RACE_HEDGE_MS = '260';
    primaryMode = 'leading_space_win';
    let outLead = '';
    for await (const d of chatDeltas('sys', [{ role: 'user', content: '法语问候' }], new AbortController().signal, false, true)) {
      if ('text' in d) outLead += d.text;
    }
    assert.equal(outLead, ' Bonjour Chuan');

    // 5d. Same lane emitting visible text followed by tool_calls must NOT emit a late search event
    primaryMode = 'text_then_tool';
    let outMixed = '';
    let mixedSawSearch = false;
    for await (const d of chatDeltas('sys', [{ role: 'user', content: '混合事件' }], new AbortController().signal, true, true)) {
      if ('text' in d) outMixed += d.text;
      if ('search' in d && d.search) mixedSawSearch = true;
    }
    assert.equal(outMixed, '我先说半句。');
    assert.equal(mixedSawSearch, false, 'late tool_call after visible text must be ignored');

    // 6. search-claim-stream flushes first-person & foreign ASCII clauses immediately while still catching claims across ", " and "—"
    const f1 = createSearchClaimFilter(true);
    let untilDash = '';
    for (const ch of '好，川哥，那我来个长句实测一下——') {
      untilDash += f1.feed(ch);
    }
    assert.equal(untilDash, '好，川哥，那我来个长句实测一下——', 'must flush immediately at —— without holding for next comma');
    assert.equal(f1.feed('清晨的雾还没散尽。') + f1.flush(), '清晨的雾还没散尽。');

    const fFr = createSearchClaimFilter(true);
    let frEarly = '';
    for (const ch of "D'accord, ") {
      frEarly += fFr.feed(ch);
    }
    assert.equal(frEarly, "D'accord, ", 'ASCII comma + space must release foreign first clause immediately');
    assert.equal(fFr.feed('Chuan Ge. ') + fFr.flush(), 'Chuan Ge. ');

    const fAsciiClaim = createSearchClaimFilter(true);
    let caughtAscii = '';
    for (const ch of '我现在, 帮你查一下。') {
      caughtAscii += fAsciiClaim.feed(ch);
    }
    caughtAscii += fAsciiClaim.flush();
    assert.match(caughtAscii, /要查询资料，请说“帮我查一下”/, 'ASCII comma must never bypass search-claim-stream');

    const f2 = createSearchClaimFilter(true);
    let caught = '';
    for (const ch of '我—帮你查。') {
      caught += f2.feed(ch);
    }
    caught += f2.flush();
    assert.match(caught, /要查询资料，请说“帮我查一下”/);
  } finally {
    primarySrv.close();
    volcSrv.close();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(stage, { recursive: true, force: true });
  }
});
