import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import { SignJWT } from 'jose';

const dir = mkdtempSync(join(tmpdir(), 'p2-voice-opt-'));
for (const key of ['PROFILE', 'DEVICES', 'CONFIG', 'ACCOUNTS', 'CONVERSATION', 'FEEDBACK']) {
  process.env[`${key}_DB_PATH`] = join(dir, `${key}.db`);
}
const SN = 'BJP00326060100200003';
process.env.AUTH_JWT_SECRET = 'p2-test-auth-secret-32-bytes-long!';
process.env.LIVEKIT_API_KEY = 'lktestkey';
process.env.LIVEKIT_API_SECRET = '0123456789abcdef0123456789abcdef';
process.env.DEVICE_SN_ALLOW = SN;
process.env.DEVICE_SESSION_RPM = '100';
process.env.MEMORY_EXTRACT_ENABLED = '0';

const {
  tuneGlobalUndiciPool,
  prewarmUpstreamPools,
  resetUpstreamPrewarmStateForTest,
} = await import('../src/net-tuning.js');
const { deviceSessionRoute } = await import('../src/routes/device-session.js');
const { deviceRegistryStore } = await import('../src/device-registry-store.js');

if (!deviceRegistryStore.get(SN)) deviceRegistryStore.add(SN, 'p2-test-device');
deviceRegistryStore.setAccountId(SN, 'dev-acct-p2-003');

test('P2-2a: net-tuning disables Node Happy-Eyeballs autoSelectFamily alongside ipv4first', async () => {
  assert.equal(dns.getDefaultResultOrder(), 'ipv4first');
  if (typeof net.getDefaultAutoSelectFamily === 'function') {
    assert.equal(net.getDefaultAutoSelectFamily(), false);
  }
  assert.equal(await tuneGlobalUndiciPool(), true);
});

test('P2-2b: prewarmUpstreamPools reuses the exact keep-alive socket for subsequent chat/completions and enforces cooldown', async () => {
  resetUpstreamPrewarmStateForTest();
  let tcpConnections = 0;
  let modelsHits = 0;
  let chatHits = 0;
  let seenAuth = '';

  const srv = http.createServer((req, res) => {
    seenAuth = String(req.headers.authorization || '');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Connection', 'keep-alive');
    if (req.url === '/v1/models') {
      modelsHits += 1;
      res.end(JSON.stringify({ data: [{ id: 'mock-fast' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      chatHits += 1;
      res.end(JSON.stringify({ id: 'chat-1' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  srv.keepAliveTimeout = 30_000;
  srv.on('connection', () => {
    tcpConnections += 1;
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as net.AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  try {
    const warmed1 = await prewarmUpstreamPools({
      targets: [{ name: 'mock-llm', url: `${baseUrl}/models`, apiKey: 'sk-mock-secret' }],
      cooldownMs: 35_000,
    });
    assert.equal(warmed1, 1);
    assert.equal(modelsHits, 1);
    assert.equal(seenAuth, 'Bearer sk-mock-secret');

    // Cooldown suppresses back-to-back prewarm calls
    const warmed2 = await prewarmUpstreamPools({
      targets: [{ name: 'mock-llm', url: `${baseUrl}/models`, apiKey: 'sk-mock-secret' }],
      cooldownMs: 35_000,
    });
    assert.equal(warmed2, 0);
    assert.equal(modelsHits, 1);

    // Subsequent chat/completions reuses the exact same warm TCP socket (tcpConnections stays 1)
    const chatRes = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sk-mock-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'mock-fast', messages: [] }),
    });
    await chatRes.arrayBuffer();
    assert.equal(chatHits, 1);
    assert.equal(tcpConnections, 1, 'subsequent chat call must reuse the prewarmed socket');
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

after(async () => {
  const sym = Symbol.for('undici.globalDispatcher.1');
  const d = (globalThis as Record<symbol, { close?: () => Promise<unknown> } | undefined>)[sym];
  await d?.close?.().catch(() => {});
});

test('P2-2c: /v1/device/session triggers asynchronous upstream pool prewarm without leaking credentials', async () => {
  resetUpstreamPrewarmStateForTest();
  let resolveWarm!: () => void;
  const warmHit = new Promise<void>((r) => {
    resolveWarm = r;
  });
  let hitCount = 0;

  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      hitCount += 1;
      resolveWarm();
      res.setHeader('Content-Type', 'application/json');
      res.end('{"data":[]}');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as net.AddressInfo).port;

  const prevPrewarm = process.env.P003_SESSION_UPSTREAM_PREWARM;
  const prevPredispatch = process.env.P003_SESSION_PREDISPATCH;
  const prevDsUrl = process.env.DEEPSEEK_BASE_URL;
  const prevDsKey = process.env.DEEPSEEK_API_KEY;
  process.env.P003_SESSION_UPSTREAM_PREWARM = '1';
  process.env.P003_SESSION_PREDISPATCH = '0';
  process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.DEEPSEEK_API_KEY = 'sk-never-log-this-secret';

  const logs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => logs.push(args.map(String).join(' '));

  try {
    const now = Math.floor(Date.now() / 1000);
    const cred = await new SignJWT({ kind: 'p003-device' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(SN)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(new TextEncoder().encode(process.env.AUTH_JWT_SECRET));

    const app = new Hono();
    app.route('/v1/device', deviceSessionRoute);

    const res = await app.request('/v1/device/session', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cred}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ device_sn: SN, trace_id: 'trace-p2-prewarm' }),
    });
    assert.equal(res.status, 200);
    await Promise.race([
      warmHit,
      new Promise((_, rej) => setTimeout(() => rej(new Error('prewarm not triggered within 1s')), 1000)),
    ]);
    assert.equal(hitCount, 1);
    assert.equal(
      logs.some((l) => l.includes('sk-never-log-this-secret')),
      false,
      'must never leak upstream API key in logs',
    );
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    if (prevPrewarm === undefined) delete process.env.P003_SESSION_UPSTREAM_PREWARM;
    else process.env.P003_SESSION_UPSTREAM_PREWARM = prevPrewarm;
    if (prevPredispatch === undefined) delete process.env.P003_SESSION_PREDISPATCH;
    else process.env.P003_SESSION_PREDISPATCH = prevPredispatch;
    if (prevDsUrl === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = prevDsUrl;
    if (prevDsKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevDsKey;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

after(async () => {
  const sym = Symbol.for('undici.globalDispatcher.1');
  const d = (globalThis as Record<symbol, { close?: () => Promise<unknown> } | undefined>)[sym];
  await d?.close?.().catch(() => {});
});
