// 本地 Hono 路由 + 临时 SQLite，只替换外部模型调用。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';

const dir = mkdtempSync(join(tmpdir(), 'style-http-'));
for (const name of ['ACCOUNTS', 'DEVICES', 'PROFILE', 'CONFIG', 'CONVERSATION', 'FEEDBACK', 'ARK', 'MEMORY_ITEMS', 'PAIRING']) {
  process.env[name + '_DB_PATH'] = join(dir, name + '.db');
}
const sn = 'BJP00326070804800006', accountId = 'device-' + sn;
Object.assign(process.env, {
  AUTH_JWT_SECRET: 'test-secret', CUSTOM_LLM_API_KEY: 'test-key', LLM_PROVIDER: 'deepseek',
  DEEPSEEK_API_KEY: 'test', DEEPSEEK_BASE_URL: 'https://model.invalid', MEMORY_EXTRACT_ENABLED: '0',
  PERSONA_TRAIT_ENABLED: '1', PERSONA_STATE_ACCOUNT_ALLOWLIST: accountId, STYLE_VOICE_MODE: 'execute',
  COMPANION_KG_DIR: join(dir, 'absent'), STYLE_VOICE_COOLDOWN_MS: '0', STYLE_VOICE_DAILY_MAX: '100',
});
const { customLlmRoute } = await import('../src/routes/custom-llm.js');
const { deviceRegistryStore } = await import('../src/device-registry-store.js');
const { armFeedback } = await import('../src/feedback-arm.js');
const { profileStore } = await import('../src/profile-store.js');
const { traitStore } = await import('../src/trait-store.js');
const { growthLedgerStore } = await import('../src/growth-ledger-store.js');
const { conversationStore } = await import('../src/conversation-store.js');
deviceRegistryStore.add(sn, 'fixture');
deviceRegistryStore.setAccountId(sn, accountId);
profileStore.upsertProfile(accountId, { nickname: '测试', birthday: '2018-01', gender: '男孩' });
const token = await new SignJWT({ accountId: 'worker', role: 'device' }).setProtectedHeader({ alg: 'HS256' })
  .setIssuer('p003').setAudience('kidshub').setExpirationTime('10m').sign(new TextEncoder().encode(process.env.AUTH_JWT_SECRET));
const post = (path: string, body: unknown, headers = {}) => customLlmRoute.request(`/${path}?room=sn-${sn}-123&token=${token}`, {
  method: 'POST', headers: { authorization: 'Bearer test-key', 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});
async function chat(text: string, specId?: string) {
  const res = await post('chat/completions', { messages: [{ role: 'user', content: text }] },
    specId ? { 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': specId } : {});
  assert.equal(res.status, 200);
  const wire = await res.text();
  assert.match(wire, /data: \[DONE\]/);
  const deltas = wire.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)).choices[0].delta);
  assert.equal(deltas[0].role, 'assistant');
  return deltas.map(d => d.content).filter(Boolean);
}
const history = () => conversationStore.list({ accountId, limit: 50 });
const ledger = () => growthLedgerStore.list(accountId, { limit: 50 }).filter(e => e.rule === 'child_voice_style');
const originalFetch = globalThis.fetch;
const prompts: string[] = [];
globalThis.fetch = async (url, init) => {
  assert.equal(url, 'https://model.invalid/chat/completions');
  prompts.push(JSON.parse(String(init?.body)).messages[0].content);
  return new Response('data: {"choices":[{"delta":{"content":"笑话来了。"}}]}\n\ndata: [DONE]\n\n');
};
try {
  const text = '小可小可切换到安静小可';
  const preview = await chat(text, 'spec-1');
  assert.deepEqual(preview, ['已切换为安静模式。']);
  assert.equal(traitStore.getTemplate(accountId), null);
  assert.equal(ledger().length, 0);
  assert.equal(history().length, 0);
  const accept = () => post('internal/speculative-persist', {
    spec_req_id: 'spec-1', turn_key: 'turn-1', user_text: text, assistant_text: preview[0],
  });
  const accepted = await accept();
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { ok: true, persisted: true, memory_excluded: true });
  assert.equal(traitStore.getTemplate(accountId), 'quiet');
  assert.ok(ledger().some(e => e.note?.includes(text)));
  assert.deepEqual(await chat('话痨模式'), ['已切换为话痨模式。']);
  assert.equal(traitStore.getTemplate(accountId), 'chatty');
  const count = ledger().length;
  assert.deepEqual(await chat('话痨模式'), ['当前已经是话痨模式啦。']);
  assert.equal(ledger().length, count);
  assert.ok(history().some(m => m.role === 'assistant' && m.text === '当前已经是话痨模式啦。'));
  assert.ok(history().every(m => m.memory_excluded));
  assert.equal(prompts.length, 0);

  const compound = '切换到搞笑模式，给我讲个笑话';
  for (const id of ['spec-2', undefined]) {
    assert.deepEqual(await chat(compound, id), ['已切换为搞笑模式。', '笑话来了。']);
    assert.equal(traitStore.getTemplate(accountId), id ? 'chatty' : 'funny');
    assert.match(prompts.at(-1)!, /搞笑小可/);
    assert.doesNotMatch(prompts.at(-1)!, /话痨小可/);
    assert.match(prompts.at(-1)!, /请不要重复确认切换/);
  }
  assert.ok(history().some(m => m.text === '已切换为搞笑模式。笑话来了。' && !m.memory_excluded));
  const feedback = await post('internal/speculative-persist', {
    turn_key: 'feedback-1', user_text: '安静模式', assistant_text: '我听到了。', feedback_gen: armFeedback(accountId),
  });
  assert.deepEqual(await feedback.json(), { ok: true, persisted: false, memory_excluded: true, reason: 'feedback' });
  assert.equal(traitStore.getTemplate(accountId), 'funny');
  assert.deepEqual(await chat('退出搞笑模式'), ['已切换为默认模式。']);
  assert.equal(traitStore.getTemplate(accountId), null);
  const replay = await accept();
  assert.deepEqual(await replay.json(), { ok: true, persisted: false, memory_excluded: true });
  assert.equal(traitStore.getTemplate(accountId), null, '旧直采回调重试不能覆盖后来的切换');
  console.log('style-intent-http passed');
} finally {
  globalThis.fetch = originalFetch;
  rmSync(dir, { recursive: true, force: true });
}
