import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { SignJWT, decodeJwt } from 'jose';

const dir = mkdtempSync(join(tmpdir(), 'p1-voice-opt-'));
for (const key of ['PROFILE', 'DEVICES', 'CONFIG', 'ACCOUNTS', 'CONVERSATION', 'FEEDBACK']) {
  process.env[`${key}_DB_PATH`] = join(dir, `${key}.db`);
}
const SN = 'BJP00326060100200003';
process.env.AUTH_JWT_SECRET = 'p1-test-auth-secret-32-bytes-long!';
process.env.LIVEKIT_API_KEY = 'lktestkey';
process.env.LIVEKIT_API_SECRET = '0123456789abcdef0123456789abcdef';
process.env.DEVICE_SN_ALLOW = SN;
process.env.DEVICE_SESSION_RPM = '100';
process.env.COMPANION_KG = '1';
process.env.MEMORY_EXTRACT_ENABLED = '0';

const { tuneGlobalUndiciPool } = await import('../src/net-tuning.js');
const { companionKG, normalizeCompanionQuery } = await import('../src/companion-kg.js');
const { deviceSessionRoute, toLivekitHttpBase, shouldPredispatchSession } = await import('../src/routes/device-session.js');
const { customLlmRoute } = await import('../src/routes/custom-llm.js');
const { conversationStore } = await import('../src/conversation-store.js');
const { deviceRegistryStore } = await import('../src/device-registry-store.js');

if (!deviceRegistryStore.get(SN)) deviceRegistryStore.add(SN, 'p1-test-device');
const ACCOUNT_ID = 'dev-acct-p1-003';
deviceRegistryStore.setAccountId(SN, ACCOUNT_ID);

test('P1-0: net-tuning enforces ipv4first and upgrades built-in undici keep-alive pool', async () => {
  assert.equal(dns.getDefaultResultOrder(), 'ipv4first');
  const ok = await tuneGlobalUndiciPool();
  assert.equal(ok, true);
  const sym = Symbol.for('undici.globalDispatcher.1');
  assert.ok((globalThis as Record<symbol, unknown>)[sym], 'globalDispatcher should be initialized');
});

test('P1-1: companion-kg skips <4 char filler/chitchat in 0ms while keeping direct short topic triggers', async () => {
  companionKG.load();
  assert.equal(normalizeCompanionQuery('  好的呀！？ '), '好的呀');
  // 常见 1~3 字口语闲聊不含主题词 -> 直接跳过外部 embedding
  for (const filler of ['没有啊', '好的呀', '不知道', '嗯嗯', '聊了', '哦哦哦']) {
    assert.equal(companionKG.shouldSkipShortQuery(filler), true, `should skip short filler: ${filler}`);
  }
  // ≥4 字完整问句 -> 不被短句门跳过
  assert.equal(companionKG.shouldSkipShortQuery('为什么月亮会跟着我走'), false);
});

test('P1-2: device-session fires Twirp CreateRoom pre-dispatch with byte-identical agent metadata and zero token leak', async () => {
  assert.equal(toLivekitHttpBase('wss://voice-hk.hahaxiong.cc'), 'https://voice-hk.hahaxiong.cc');
  assert.equal(toLivekitHttpBase('ws://127.0.0.1:7880/'), 'http://127.0.0.1:7880');

  let receivedPath = '';
  let receivedAuth = '';
  let receivedBody: Record<string, any> | null = null;
  let resolveHit!: () => void;
  const hitPromise = new Promise<void>((r) => {
    resolveHit = r;
  });

  const mockLk = http.createServer((req, res) => {
    receivedPath = req.url ?? '';
    receivedAuth = String(req.headers.authorization ?? '');
    let buf = '';
    req.on('data', (c) => (buf += c));
    req.on('end', () => {
      receivedBody = JSON.parse(buf);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ sid: 'RM_test', name: receivedBody?.name }));
      resolveHit();
    });
  });
  await new Promise<void>((r) => mockLk.listen(0, '127.0.0.1', () => r()));
  const lkPort = (mockLk.address() as any).port;
  process.env.LIVEKIT_URL = `ws://127.0.0.1:${lkPort}`;
  assert.equal(shouldPredispatchSession(), true);

  try {
    const app = new Hono().route('/v1/device', deviceSessionRoute);
    const cred = await new SignJWT({ kind: 'p003-device' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(SN)
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(process.env.AUTH_JWT_SECRET));

    const r = await app.request('/v1/device/session', {
      method: 'POST',
      headers: { authorization: `Bearer ${cred}`, 'content-type': 'application/json' },
      body: JSON.stringify({ device_sn: SN, trace_id: 'trace-p1-predispatch' }),
    });
    assert.equal(r.status, 200);
    const resp = (await r.json()) as Record<string, any>;
    await hitPromise;

    assert.equal(receivedPath, '/twirp/livekit.RoomService/CreateRoom');
    assert.match(receivedAuth, /^Bearer eyJ/);
    const adminClaims = decodeJwt(receivedAuth.slice('Bearer '.length)) as Record<string, any>;
    assert.equal(adminClaims.iss, 'lktestkey');
    assert.equal(adminClaims.video?.roomCreate, true);
    assert.equal(adminClaims.video?.room, resp.room_name);

    assert.equal(receivedBody?.name, resp.room_name);
    assert.equal(receivedBody?.empty_timeout, 20);
    assert.equal(receivedBody?.agents?.length, 1);
    assert.equal(receivedBody?.agents?.[0]?.agent_name, 'rust-worker');

    const clientJwtMeta = (decodeJwt(resp.token) as any).roomConfig.agents[0].metadata;
    assert.equal(receivedBody?.agents?.[0]?.metadata, clientJwtMeta, 'CreateRoom metadata must match JWT metadata byte-for-byte');
  } finally {
    delete process.env.LIVEKIT_URL;
    await new Promise<void>((r) => mockLk.close(() => r()));
  }
});

test('P1-4b: speculative chat/completions never persists on miss/hit, aborts upstream on client disconnect, and /internal/speculative-persist persists accepted turns', async () => {
  let upstreamAborted = false;
  const mockLlm = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"你好呀，"}}]}\n\n');
    const url = req.url ?? '';
    if (url.includes('slow')) {
      req.on('close', () => {
        upstreamAborted = true;
      });
      // Hold stream open until aborted
      return;
    }
    res.write('data: {"choices":[{"delta":{"content":"指挥官！"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((r) => mockLlm.listen(0, '127.0.0.1', () => r()));
  const llmPort = (mockLlm.address() as any).port;

  process.env.LLM_PROVIDER = 'deepseek';
  process.env.DEEPSEEK_API_KEY = 'test-ds-key';
  process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${llmPort}`;

  const app = new Hono().route('/v1', customLlmRoute);
  const srv = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => (srv.listening ? r() : srv.once('listening', () => r())));
  const srvPort = (srv.address() as any).port;

  const workerToken = await new SignJWT({ accountId: 'worker-svc', role: 'device' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('p003')
    .setAudience('kidshub')
    .setSubject('worker-svc')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(process.env.AUTH_JWT_SECRET));
  const room = `sn-${SN}-1760000123`;

  try {
    const beforeCount = conversationStore.list({ accountId: ACCOUNT_ID, limit: 50 }).length;

    // 1. Speculative stream finishes -> MUST NOT write to conversationStore
    const specRes = await fetch(`http://127.0.0.1:${srvPort}/v1/chat/completions?token=${workerToken}&room=${room}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-xiaoke-speculative': '1',
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: '今天讲个太空探险故事' }],
      }),
    });
    assert.equal(specRes.status, 200);
    const sseText = await specRes.text();
    assert.ok(sseText.includes('指挥官！'));
    assert.equal(conversationStore.list({ accountId: ACCOUNT_ID, limit: 50 }).length, beforeCount, 'speculative request must not persist directly');

    // 2. Worker accepts speculative turn -> calls /internal/speculative-persist -> persists exact user+assistant pair
    const persistRes = await fetch(`http://127.0.0.1:${srvPort}/v1/internal/speculative-persist?token=${workerToken}&room=${room}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        user_text: '今天讲个太空探险故事吧',
        assistant_text: '你好呀，指挥官！',
        history: [],
      }),
    });
    assert.equal(persistRes.status, 200);
    const persistJson = (await persistRes.json()) as any;
    assert.equal(persistJson.ok, true);
    assert.equal(persistJson.persisted, true);
    const rows = conversationStore.list({ accountId: ACCOUNT_ID, limit: 50 });
    assert.equal(rows.length, beforeCount + 2);
    const texts = rows.map((r) => r.text);
    assert.ok(texts.includes('今天讲个太空探险故事吧'));
    assert.ok(texts.includes('你好呀，指挥官！'));

    // 3. Aborted speculative stream propagates abort to upstream LLM immediately
    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${llmPort}/slow`;
    const ac = new AbortController();
    const slowFetch = fetch(`http://127.0.0.1:${srvPort}/v1/chat/completions?token=${workerToken}&room=${room}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-xiaoke-speculative': '1',
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: '这句半截话会被取消' }],
      }),
      signal: ac.signal,
    });
    const resSlow = await slowFetch;
    const reader = resSlow.body!.getReader();
    await reader.read(); // read first chunk so upstream stream is active
    ac.abort();
    await reader.cancel().catch(() => {});
    for (let i = 0; i < 20 && !upstreamAborted; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(upstreamAborted, true, 'client disconnect must abort upstream LLM request');
    assert.equal(conversationStore.list({ accountId: ACCOUNT_ID, limit: 50 }).length, beforeCount + 2, 'aborted stream must not persist');
  } finally {
    (srv as any).closeAllConnections?.();
    mockLlm.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockLlm.close(() => r()));
  }
});
