import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { SignJWT, decodeJwt } from 'jose';

const dir = mkdtempSync(join(tmpdir(), 'p003-voice-tuning-'));
process.chdir(dir);
for (const key of ['CONFIG', 'DEVICES', 'ACCOUNTS', 'PROFILE', 'CONVERSATION', 'FEEDBACK', 'SMS', 'PAIRING', 'OTA', 'DIAGNOSTICS', 'TELEMETRY']) {
  process.env[key + '_DB_PATH'] = join(dir, key + '.db');
}
const AUTH_SECRET = 'test-auth-secret-voice-tuning-20261214-0123456789';
const LK_SECRET = 'test-lk-secret-voice-tuning-20261214-0123456789';
const TEST_SN = 'BJP00326081002000021';

Object.assign(process.env, {
  STUDIO_USER: 'fake-admin',
  STUDIO_PASS: 'fake-password',
  STUDIO_EDITOR_USERS: 'fake-editor',
  STUDIO_EDITOR_PASS: 'fake-password',
  STUDIO_GUEST_USER: 'fake-guest',
  STUDIO_GUEST_PASS: 'fake-password',
  AUTH_JWT_SECRET: AUTH_SECRET,
  LIVEKIT_API_KEY: 'voicekey',
  LIVEKIT_API_SECRET: LK_SECRET,
  LIVEKIT_URL: '',
  P003_SESSION_PREDISPATCH: '0',
  P003_SESSION_UPSTREAM_PREWARM: '0',
  DEVICE_SN_ALLOW: TEST_SN,
  ONESHOT_FIRST_TURN_AGENT_NAME: 'rust-worker',
  ONESHOT_FIRST_TURN_POLICY: 'capability',
});

const { authRoute } = await import('../src/routes/auth.js');
const { adminDataRoute } = await import('../src/routes/admin-data.js');
const { deviceSessionRoute } = await import('../src/routes/device-session.js');
const { configStore } = await import('../src/config-store.js');
const {
  DEFAULT_VOICE_CHAIN_TUNING,
  VOICE_CHAIN_TUNING_KEY,
  getVoiceChainTuningView,
} = await import('../src/voice-tuning.js');

const app = new Hono();
app.route('/api/auth', authRoute);
app.route('/api/admin', adminDataRoute);
app.route('/v1/device', deviceSessionRoute);

const adminPath = '/api/admin/worker-voice/tuning';

// 1. Unauthenticated access rejected
assert.equal((await app.request(adminPath)).status, 401);

// 2. RBAC: admin 200, editor/guest 403
let adminToken = '';
for (const role of ['admin', 'editor', 'guest'] as const) {
  const login = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'fake-' + role, password: 'fake-password' }),
  });
  assert.equal(login.status, 200);
  const tok = ((await login.json()) as { token: string }).token;
  if (role === 'admin') adminToken = tok;

  const getRes = await app.request(adminPath, {
    headers: { Authorization: 'Bearer ' + tok },
  });
  assert.equal(getRes.status, role === 'admin' ? 200 : 403);

  const putRes = await app.request(adminPath, {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + tok, 'content-type': 'application/json' },
    body: JSON.stringify({ tuning: DEFAULT_VOICE_CHAIN_TUNING }),
  });
  assert.equal(putRes.status, role === 'admin' ? 200 : 403);

  const delRes = await app.request(adminPath, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + tok },
  });
  assert.equal(delRes.status, role === 'admin' ? 200 : 403);
}

// 3. Initial default view = 600ms balanced preset
const initialRes = await app.request(adminPath, {
  headers: { Authorization: 'Bearer ' + adminToken },
});
assert.equal(initialRes.status, 200);
const initialBody = (await initialRes.json()) as Record<string, any>;
assert.equal(initialBody.ok, true);
assert.equal(initialBody.source, 'default');
assert.deepEqual(initialBody.tuning, DEFAULT_VOICE_CHAIN_TUNING);
assert.equal(initialBody.tuning.greeting_speech_grace_ms, 600);
assert.equal(initialBody.tuning.empty_greet_handoff_enabled, true);
assert.ok(Array.isArray(initialBody.presets) && initialBody.presets.length >= 5);

// 4. Validation strictly rejects out-of-range, non-integer, unknown keys, or quiet > grace
const put = (body: unknown) =>
  app.request(adminPath, {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const badCases = [
  null,
  {},
  { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING, greeting_speech_grace_ms: 200 } }, // < 320
  { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING, greeting_speech_grace_ms: 1800 } }, // > 1600
  { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING, greeting_speech_grace_ms: 600.5 } }, // float
  { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING, greeting_speech_grace_ms: 420, greeting_fresh_quiet_ms: 500 } }, // quiet > grace
  { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING, empty_greet_handoff_enabled: 'true' } }, // non-bool
  { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING, filler_hedge_delay_ms: 150 } }, // between 1..299
  { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING, tts_first_clause_min: 1 } }, // 1 invalid (must be 0 or 2..20)
  { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING, device_reply_exit_coalesce_ms: 600 } }, // > 500
  { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING, unknown_key: 1 } },
  { tuning: DEFAULT_VOICE_CHAIN_TUNING, extra_root: true },
];
for (const bad of badCases) {
  const r = await put(bad);
  assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
}

// 5. Save custom tuning (e.g. 500ms agile tier + custom cloud params) -> propagates to /v1/device/session & /prefetch & signed JWT metadata
const customTuning = {
  greeting_speech_grace_ms: 500,
  empty_greet_handoff_enabled: false,
  greeting_fresh_quiet_ms: 300,
  filler_hedge_delay_ms: 0,
  tts_first_clause_min: 6,
  tts_lookahead_enabled: false,
  device_reply_exit_coalesce_ms: 180,
};
const saveRes = await put({ tuning: customTuning, note: '灰度调优测试' });
assert.equal(saveRes.status, 200);
const savedView = (await saveRes.json()) as Record<string, any>;
assert.equal(savedView.source, 'override');
assert.deepEqual(savedView.tuning, customTuning);
assert.equal(savedView.override.updated_by, 'fake-admin');
assert.equal(savedView.override.note, '灰度调优测试');

// Sign a valid device JWT to hit /v1/device/session/prefetch and /v1/device/session
const nowSec = Math.floor(Date.now() / 1000);
const deviceJwt = await new SignJWT({ kind: 'p003-device' })
  .setProtectedHeader({ alg: 'HS256' })
  .setSubject(TEST_SN)
  .setIssuedAt(nowSec)
  .setExpirationTime(nowSec + 3600)
  .sign(new TextEncoder().encode(AUTH_SECRET));

const prefetchRes = await app.request('/v1/device/session/prefetch', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + deviceJwt },
});
assert.equal(prefetchRes.status, 200);
const prefetchJson = (await prefetchRes.json()) as Record<string, any>;
assert.deepEqual(prefetchJson.voice_tuning, {
  version: 1,
  greeting_speech_grace_ms: 500,
  empty_greet_handoff_enabled: false,
  greeting_fresh_quiet_ms: 300,
});

const sessRes = await app.request('/v1/device/session', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + deviceJwt, 'content-type': 'application/json' },
  body: JSON.stringify({
    device_sn: TEST_SN,
    trace_id: 'trace-vt-001',
    supports: ['oneshot_first_turn_v1', 'local_receipt_v1'],
  }),
});
assert.equal(sessRes.status, 200);
const sessJson = (await sessRes.json()) as Record<string, any>;
assert.deepEqual(sessJson.voice_tuning, {
  version: 1,
  greeting_speech_grace_ms: 500,
  empty_greet_handoff_enabled: false,
  greeting_fresh_quiet_ms: 300,
});
const claims = decodeJwt(sessJson.token) as Record<string, any>;
const agentMeta = JSON.parse(claims.roomConfig.agents[0].metadata);
assert.deepEqual(agentMeta.voice_tuning, {
  version: 1,
  empty_greet_shortcut_enabled: false,
  filler_hedge_delay_ms: 0,
  tts_first_clause_min: 6,
  tts_lookahead_enabled: false,
  device_reply_exit_coalesce_ms: 180,
});

// 6. Corrupt DB flag safely falls back to 600ms defaults without breaking session issuance
configStore.setFlag(VOICE_CHAIN_TUNING_KEY, '{corrupt-json', 'manual');
assert.equal(getVoiceChainTuningView().source, 'default');
assert.deepEqual(getVoiceChainTuningView().tuning, DEFAULT_VOICE_CHAIN_TUNING);

// 7. DELETE resets back to clean default (600ms + empty_greet_handoff_enabled=true)
await put({ tuning: customTuning });
const delOk = await app.request(adminPath, {
  method: 'DELETE',
  headers: { Authorization: 'Bearer ' + adminToken },
});
assert.equal(delOk.status, 200);
const afterDel = (await delOk.json()) as Record<string, any>;
assert.equal(afterDel.source, 'default');
assert.deepEqual(afterDel.tuning, DEFAULT_VOICE_CHAIN_TUNING);

rmSync(dir, { recursive: true, force: true });
console.log('voice-tuning: RBAC, strict validation, persistence, session/prefetch/JWT propagation, corrupt-DB fallback & reset PASS');
process.exit(0);
