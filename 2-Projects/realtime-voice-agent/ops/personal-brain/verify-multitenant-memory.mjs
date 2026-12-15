// End-to-end verification of multi-tenant isolation (<=20 tenants), host-capability gating,
// contextual & episodic Memory Card recall, cross-room <30min continuity, S1v3 speculative
// settle attribution, and tenant-level preferred_address nickname lock.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'multitenant-mem-'));
const primaryOwner = 'personal-owner';
const consoleKey = randomBytes(32).toString('hex');
const workerKey = randomBytes(32).toString('hex');
const consoleKeyFile = join(dir, 'console.key');
writeFileSync(consoleKeyFile, consoleKey, { mode: 0o600 });

Object.assign(process.env, {
  BRAIN_DATA_DIR: dir,
  BRAIN_OWNER_ID: primaryOwner,
  BRAIN_WORKER_KEY: workerKey,
  BRAIN_CONSOLE_KEY_FILE: consoleKeyFile,
  BRAIN_TENANT_ALLOWLIST: 'owner,tenant-02,tenant-03',
  BRAIN_CPA_WEB_SEARCH: '1',
  BRAIN_UPSTREAM_BASE_URL: 'https://mt-brain.invalid/v1',
  BRAIN_UPSTREAM_API_KEY: 'fixture-key',
  BRAIN_UPSTREAM_MODEL: 'fixture-chat-model',
  BRAIN_HOMEHUB_DEVICES: JSON.stringify([
    { id: 'switch.study_light', area: '书房', name: '灯', aliases: ['书房灯'], write: true },
  ]),
  HOMEHUB_VOICE_TOKEN: 'fixture-home-token',
  HOMEHUB_BASE_URL: 'http://home-hub:8095',
});

const listen = Server.prototype.listen;
const fetchLocal = globalThis.fetch;
let server;
let homeHubCalls = 0;
let nextExtractionJson = {};
const capturedChats = [];

Server.prototype.listen = function (_port, ...args) {
  server = this;
  return listen.call(this, 0, '127.0.0.1', ...args.slice(1));
};

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === 'home-hub') {
    homeHubCalls++;
    const body = JSON.parse(init.body);
    return Response.json({
      entity_id: body.entity_id,
      status: 'confirmed_cloud',
      requested: 0,
      after: 0,
      readback_attempts: 1,
      tx_id: 'home-tx-' + homeHubCalls,
    });
  }
  if (url.hostname === 'news.cctv.com' || url.hostname.endsWith('.cctv.com')) {
    return Response.json({
      data: {
        list: [
          {
            title: '神舟载人飞船完成空间站交会对接任务',
            url: 'https://news.cctv.com/2026/12/15/ARTI123456.shtml',
            focus_date: '2026-12-15 10:00:00',
            brief: '央视网消息，神舟载人飞船顺利完成交会对接。',
          },
        ],
      },
    });
  }
  assert.equal(url.hostname, 'mt-brain.invalid', `unexpected external fetch to ${url.href}`);
  const body = JSON.parse(init.body);
  if (url.pathname === '/v1/responses') {
    const q = String(body.input ?? '');
    return Response.json({
      status: 'completed',
      output: [
        { type: 'web_search_call', status: 'completed', action: { type: 'search' } },
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{
            type: 'output_text',
            text: `神舟载人飞船（${q}）资料已核实。`,
            annotations: [{ type: 'url_citation', title: '航天公开资料', url: 'https://example.org/space' }],
          }],
        },
      ],
    });
  }
  // Extraction requests use stream: false (or omit stream)
  if (!body.stream) {
    const payload = typeof nextExtractionJson === 'function' ? nextExtractionJson(body) : nextExtractionJson;
    return Response.json({
      model: 'fixture-extract-model',
      choices: [{ message: { content: JSON.stringify(payload ?? {}) } }],
    });
  }
  const sys = body.messages.find(m => m.role === 'system')?.content ?? '';
  const lastUser = body.messages.filter(m => m.role === 'user').at(-1)?.content ?? '';
  capturedChats.push({ sys, lastUser, messages: body.messages });
  const chunk = JSON.stringify({
    model: 'fixture-chat-model',
    choices: [{ delta: { content: '收到，我们可以按你的节奏来安排。' }, finish_reason: 'stop' }],
  });
  return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
};

const mkRoom = () => 'pv-' + randomBytes(16).toString('hex');

try {
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while (!server?.listening) await wait(5);
  const base = 'http://127.0.0.1:' + server.address().port;

  async function chat(room, text, { ownerHeader, turn = 1, store = true, bySessionHeader = false } = {}) {
    const url = bySessionHeader ? `${base}/v1/chat/completions` : `${base}/v1/chat/completions?room=${room}`;
    const headers = {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      ...(bySessionHeader ? { 'x-personal-session': room } : { 'x-personal-turn': String(turn) }),
      ...(ownerHeader !== undefined ? { 'x-personal-owner': ownerHeader } : {}),
    };
    return fetchLocal(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ store, messages: [{ role: 'user', content: text }] }),
    });
  }

  async function chatJson(room, text, opts = {}) {
    const res = await chat(room, text, opts);
    assert.equal(res.status, 200, `expected 200 for "${text}", got ${res.status}`);
    return res.json();
  }

  // -------------------------------------------------------------------------
  // 1. Multi-Tenant Slug Admission, Alias Mapping & Room Ownership Boundaries
  // -------------------------------------------------------------------------
  const roomA1 = mkRoom();
  const roomB1 = mkRoom();

  // Invalid slug & disallowed slug checks
  assert.equal((await chat(mkRoom(), '你好', { ownerHeader: '../bad' })).status, 400);
  assert.equal((await chat(mkRoom(), '你好', { ownerHeader: 'tenant-99' })).status, 403);

  // Conflicting x-personal-session vs ?room= must return 400
  const conflictRes = await fetchLocal(`${base}/v1/chat/completions?room=${roomA1}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      'x-personal-session': roomB1,
      'x-personal-owner': 'owner',
    },
    body: JSON.stringify({ store: true, messages: [{ role: 'user', content: '测试冲突会话头' }] }),
  });
  assert.equal(conflictRes.status, 400);

  // Open roomA1 as primary owner ('owner' -> 'personal-owner')
  const openA1 = await fetchLocal(`${base}/v1/handoff`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      'x-personal-session': roomA1,
      'x-personal-owner': 'owner',
    },
    body: JSON.stringify({ op: 'open', previous: null }),
  });
  assert.equal(openA1.status, 200);

  // Tenant B ('tenant-02') must get 409 trying to speak in Tenant A's roomA1 or claim previous: roomA1
  assert.equal((await chat(roomA1, '你好', { ownerHeader: 'tenant-02' })).status, 409);
  const hijackHandoff = await fetchLocal(`${base}/v1/handoff`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      'x-personal-session': roomB1,
      'x-personal-owner': 'tenant-02',
    },
    body: JSON.stringify({ op: 'open', previous: roomA1 }),
  });
  assert.equal(hijackHandoff.status, 409);

  // Legitimate open for Tenant B on roomB1 succeeds
  const openB1 = await fetchLocal(`${base}/v1/handoff`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      'x-personal-session': roomB1,
      'x-personal-owner': 'tenant-02',
    },
    body: JSON.stringify({ op: 'open', previous: null }),
  });
  assert.equal(openB1.status, 200);

  // -------------------------------------------------------------------------
  // 2. Host-Exclusive Capability Isolation (HomeHub, Feishu, ASR Words, Cues)
  // -------------------------------------------------------------------------
  // Configure a private cue phrase in OwnerConsole
  const cueHeaders = { authorization: `Bearer ${consoleKey}`, 'content-type': 'application/json' };
  const cueLib = await (await fetchLocal(`${base}/internal/console/cue-scenes`, { headers: cueHeaders })).json();
  const customCue = {
    id: 'owner_private_plan',
    name: '专属方案',
    keywords: ['专属方案'],
    phrases: ['让我想想川哥的专属方案。'],
    waitMs: 100,
    enabled: true,
  };
  const cueCfgRes = await fetchLocal(`${base}/internal/console/cue-scenes`, {
    method: 'PUT',
    headers: cueHeaders,
    body: JSON.stringify({ ...cueLib, scenes: [...cueLib.scenes, customCue] }),
  });
  assert.equal(cueCfgRes.status, 200);

  const cuesPrimary = await (await fetchLocal(`${base}/v1/cue-phrases`, {
    headers: { authorization: `Bearer ${workerKey}`, 'x-personal-owner': 'owner' },
  })).json();
  assert.ok(cuesPrimary.phrases.includes('让我想想川哥的专属方案。'));

  const cuesTenantB = await (await fetchLocal(`${base}/v1/cue-phrases`, {
    headers: { authorization: `Bearer ${workerKey}`, 'x-personal-owner': 'tenant-02' },
  })).json();
  assert.deepEqual(cuesTenantB, { revision: 0, phrases: [] });

  // Primary owner can control HomeHub switch
  const homeA = await chatJson(roomA1, '关书房灯', { ownerHeader: 'owner', turn: 1 });
  assert.equal(homeA.tool, 'home');
  assert.equal(homeA.operation?.verified, true);
  assert.equal(homeHubCalls, 1);

  // Tenant B is blocked from HomeHub, Feishu message drafts, ASR lexicon, and smart-home routine steps
  const homeB = await chatJson(roomB1, '关书房灯', { ownerHeader: 'tenant-02', turn: 1 });
  assert.equal(homeB.tool, 'home');
  assert.equal(homeB.operation?.verified, false);
  assert.equal(homeHubCalls, 1, 'Tenant B must never trigger HomeHub HTTP call');

  const msgB = await chatJson(roomB1, '起草一条消息：今晚八点评审', { ownerHeader: 'tenant-02', turn: 2 });
  assert.equal(msgB.tool, 'message_draft');
  assert.equal(msgB.operation?.verified, false);

  const asrB = await chatJson(roomB1, '请把星辰智控加入我的识别热词库', { ownerHeader: 'tenant-02', turn: 3 });
  assert.equal(asrB.tool, 'asr_words');
  assert.equal(asrB.operation?.verified, false);

  const routineB = await chatJson(roomB1, '设置口令“晚安模式”：关书房灯', { ownerHeader: 'tenant-02', turn: 4 });
  assert.equal(routineB.tool, 'routine');
  assert.equal(routineB.operation?.verified, false);

  // -------------------------------------------------------------------------
  // 3. 4-Digit Background Search Job Cross-Tenant Isolation
  // -------------------------------------------------------------------------
  const bgStartA = await chatJson(roomA1, '在后台帮我查一下量子计算的公开原理进展', { ownerHeader: 'owner', turn: 2 });
  const digitsMatch = /任务号([0-9] [0-9] [0-9] [0-9])/u.exec(bgStartA.choices[0].message.content);
  assert.ok(digitsMatch, `expected 4-digit background job ID, got: ${bgStartA.choices[0].message.content}`);
  const jobId = digitsMatch[1].replace(/\s+/g, '');
  await wait(150);

  // Tenant B attempts to claim Tenant A's 4-digit background job ID -> rejected!
  const bgStealB = await chatJson(roomB1, `领取后台任务 ${jobId}`, { ownerHeader: 'tenant-02', turn: 5 });
  assert.match(bgStealB.choices[0].message.content, /没有找到可领取的后台任务/u);

  // Tenant A claims its own background job -> succeeds!
  const bgClaimA = await chatJson(roomA1, `领取后台任务 ${jobId}`, { ownerHeader: 'owner', turn: 3 });
  assert.match(bgClaimA.choices[0].message.content, /神舟载人飞船/u);

  // -------------------------------------------------------------------------
  // 4. Contextual Memory Card Recall + Zero Cross-Tenant Memory Bleed
  // -------------------------------------------------------------------------
  await chatJson(roomA1, '记住，以后叫我川哥。我喜欢喝冰美式，不喜欢香菜。', { ownerHeader: 'owner', turn: 4 });
  await chatJson(roomB1, '记住，我不喜欢冰美式，我喜欢喝桂花乌龙。', { ownerHeader: 'tenant-02', turn: 6 });

  const profileDb = new DatabaseSync(join(dir, 'profile.sqlite'));
  const convDb = new DatabaseSync(join(dir, 'conversations.sqlite'));

  // Natural dietary chat for Tenant A (does NOT mention "冰美式" in question!)
  const roomA2 = mkRoom();
  capturedChats.length = 0;
  await chatJson(roomA2, '下午犯困想点杯饮品提神，帮我推荐一下吧', { ownerHeader: 'owner', turn: 1 });
  assert.equal(capturedChats.length, 1);
  const promptA = capturedChats[0].sys;
  assert.ok(promptA.includes('【主人偏好】喜欢冰美式'), `Tenant A prompt missing 喜欢冰美式: ${promptA}`);
  assert.ok(promptA.includes('【主人偏好】不喜欢香菜'), `Tenant A prompt missing 不喜欢香菜: ${promptA}`);
  assert.ok(!promptA.includes('桂花乌龙'), 'Tenant A prompt must never contain Tenant B preference');

  const recallRowsA = profileDb.prepare(
    "SELECT mode, memory_ids, source_ids FROM personal_turn_recall WHERE account_id='personal-owner' ORDER BY rowid DESC LIMIT 1"
  ).get();
  assert.equal(recallRowsA.mode, 'model');
  assert.ok(JSON.parse(recallRowsA.memory_ids).length >= 2, `expected >=2 recalled memoryIds, got ${recallRowsA.memory_ids}`);
  assert.ok(JSON.parse(recallRowsA.source_ids).length >= 1);

  // Same natural dietary chat for Tenant B -> strictly Tenant B's own memories
  const roomB2 = mkRoom();
  capturedChats.length = 0;
  await chatJson(roomB2, '下午犯困想点杯饮品提神，帮我推荐一下吧', { ownerHeader: 'tenant-02', turn: 1 });
  assert.equal(capturedChats.length, 1);
  const promptB = capturedChats[0].sys;
  assert.ok(promptB.includes('【主人偏好】喜欢桂花乌龙'), `Tenant B prompt missing 喜欢桂花乌龙: ${promptB}`);
  assert.ok(promptB.includes('【主人偏好】不喜欢冰美式'), `Tenant B prompt missing 不喜欢冰美式: ${promptB}`);
  assert.ok(!promptB.includes('香菜') && !promptB.includes('川哥'), 'Tenant B prompt leaked Tenant A memory');

  // Unrelated pure generic story request must NOT inject unrelated dietary memories
  capturedChats.length = 0;
  await chatJson(roomA2, '给我讲个简短的故事', { ownerHeader: 'owner', turn: 2 });
  assert.equal(capturedChats.length, 1);
  const genericRecallA = profileDb.prepare(
    "SELECT memory_ids FROM personal_turn_recall WHERE account_id='personal-owner' ORDER BY rowid DESC LIMIT 1"
  ).get();
  assert.deepEqual(JSON.parse(genericRecallA.memory_ids), []);

  // -------------------------------------------------------------------------
  // 5. Adult Episodic Extraction (event / concern / relation) + Companion Recall
  // -------------------------------------------------------------------------
  nextExtractionJson = {
    events: ['刚接手多租户语音内测方案'],
    relations: [{ name: '老张', desc: '搭档同事' }],
    concerns: [{ content: '下周二去口腔医院看牙', due_text: '下周二' }],
  };
  await chatJson(
    roomA2,
    '我今天刚接手多租户语音内测方案，老张是我搭档同事，另外下周二去口腔医院看牙。',
    { ownerHeader: 'owner', turn: 3 },
  );
  // Wait for async extraction to commit
  for (let i = 0; i < 40; i++) {
    const cnt = Number(profileDb.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE account_id='personal-owner' AND status='active'").get().n);
    if (cnt >= 4) break;
    await wait(25);
  }
  nextExtractionJson = {};

  const extractedTypes = profileDb.prepare(
    "SELECT type, subject, content, source_msg_id FROM memory_item WHERE account_id='personal-owner' AND status='active'"
  ).all();
  assert.ok(extractedTypes.some(r => r.type === 'event' && r.content.includes('多租户语音内测方案') && r.source_msg_id));
  assert.ok(extractedTypes.some(r => r.type === 'relation' && r.subject === '老张' && r.source_msg_id));
  assert.ok(extractedTypes.some(r => r.type === 'concern' && r.content.includes('口腔医院看牙') && r.source_msg_id));

  // New room open-companion chat recalls concern & event and updates last_injected_at
  const roomA3 = mkRoom();
  capturedChats.length = 0;
  await chatJson(roomA3, '随便聊聊，这周我有什么事得记着点？', { ownerHeader: 'owner', turn: 1 });
  const openPromptA = capturedChats[0].sys;
  assert.ok(openPromptA.includes('【主人近期挂心事】下周二去口腔医院看牙'), `missing concern in open chat: ${openPromptA}`);
  assert.ok(openPromptA.includes('【近期动态】刚接手多租户语音内测方案'), `missing event in open chat: ${openPromptA}`);
  assert.ok(openPromptA.includes('最早互动记录日期：'), `Tenant A prompt missing first-contact date: ${openPromptA}`);
  const injectedCount = Number(profileDb.prepare(
    "SELECT COUNT(*) AS n FROM memory_item WHERE account_id='personal-owner' AND last_injected_at IS NOT NULL AND last_injected_at > 0"
  ).get().n);
  assert.ok(injectedCount >= 2, 'expected memory_item.last_injected_at to be updated on actual chat recall');

  // People-domain chat + direct relation recall
  capturedChats.length = 0;
  await chatJson(roomA3, '我和同事沟通配合要注意什么？', { ownerHeader: 'owner', turn: 2 });
  assert.ok(capturedChats[0].sys.includes('【人物关系】老张是搭档同事'), `missing relation in people chat: ${capturedChats[0].sys}`);

  capturedChats.length = 0;
  await chatJson(roomA3, '老张最近在忙啥，我该怎么跟他配合？', { ownerHeader: 'owner', turn: 3 });
  assert.ok(capturedChats[0].sys.includes('【人物关系】老张是搭档同事'), 'tokenMatch on 老张 must inject relation');

  const directRel = await chatJson(roomA3, '你还记得我提过的老张是谁吗？', { ownerHeader: 'owner', turn: 4 });
  assert.equal(directRel.tool, 'memory');
  assert.match(directRel.choices[0].message.content, /老张.*搭档同事/u);

  // -------------------------------------------------------------------------
  // 6. Same-Tenant Cross-Room <30min Continuity + Deletion Cleanliness
  // -------------------------------------------------------------------------
  const roomBridge1 = mkRoom();
  await chatJson(roomBridge1, '我正在排查飞牛二号容器的音频缓冲区抖动问题', { ownerHeader: 'owner', turn: 1 });

  const roomBridge2 = mkRoom();
  capturedChats.length = 0;
  await chatJson(roomBridge2, '接着刚才说的继续聊聊，下一步该测什么？', { ownerHeader: 'owner', turn: 1 });
  assert.ok(
    capturedChats[0].sys.includes('【上一通对话衔接') && capturedChats[0].sys.includes('音频缓冲区抖动'),
    `expected <30min cross-room continuity bridge, got: ${capturedChats[0].sys}`,
  );

  // Delete that turn in roomBridge1 -> verify a subsequent roomBridge3 never resurrects it!
  const delPrev = await chatJson(roomBridge1, '删除刚才那轮对话', { ownerHeader: 'owner', turn: 2 });
  assert.equal(delPrev.tool, 'privacy');
  const delConf = await chatJson(roomBridge1, '确认删除', { ownerHeader: 'owner', turn: 3 });
  assert.equal(delConf.tool, 'privacy');

  const roomBridge3 = mkRoom();
  capturedChats.length = 0;
  await chatJson(roomBridge3, '接着刚才说的继续聊聊', { ownerHeader: 'owner', turn: 1 });
  assert.ok(!capturedChats[0].sys.includes('音频缓冲区抖动'), 'deleted turn must never appear in cross-room bridge');

  // -------------------------------------------------------------------------
  // 7. S1v3 Speculative Preview + Settle Attribution (Zero Premature Write)
  // -------------------------------------------------------------------------
  const roomSpec = mkRoom();
  await fetchLocal(`${base}/v1/handoff`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      'x-personal-session': roomSpec,
      'x-personal-owner': 'owner',
    },
    body: JSON.stringify({ op: 'open', previous: null }),
  });

  const beforeSpecTurns = Number(convDb.prepare("SELECT COUNT(*) AS n FROM conversation WHERE session_id=?").get(roomSpec).n);
  capturedChats.length = 0;
  const specRes = await fetchLocal(`${base}/v1/chat/completions?room=${roomSpec}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      'x-personal-owner': 'owner',
      'x-personal-speculative': '1',
      'x-personal-turn': '1',
    },
    body: JSON.stringify({
      stream: true,
      store: true,
      messages: [{ role: 'user', content: '周末早晨喝点什么饮料提神好？' }],
    }),
  });
  assert.equal(specRes.status, 200);
  const specSse = await specRes.text();
  assert.ok(specSse.includes('[DONE]'));
  assert.ok(capturedChats[0].sys.includes('【主人偏好】喜欢冰美式'));
  // Speculation alone must not persist conversation turns
  assert.equal(Number(convDb.prepare("SELECT COUNT(*) AS n FROM conversation WHERE session_id=?").get(roomSpec).n), beforeSpecTurns);

  // Settle speculative turn with spec_id -> must persist conversation + non-empty personal_turn_recall,
  // and duplicate settle with the same spec_id must be strictly idempotent (zero duplicate rows)!
  const specId1 = 'specid_test_bargein_idempotent_001';
  const specRes2 = await fetchLocal(`${base}/v1/chat/completions?room=${roomSpec}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      'x-personal-owner': 'owner',
      'x-personal-speculative': '1',
      'x-personal-spec-id': specId1,
    },
    body: JSON.stringify({
      stream: true,
      store: true,
      messages: [{ role: 'user', content: '周末早晨喝点什么饮料提神好？' }],
    }),
  });
  assert.equal(specRes2.status, 200);
  await specRes2.text();

  const settlePayload = {
    user: '周末早晨喝点什么饮料提神好？',
    assistant: '可以来一杯你平时喜欢的冰美式',
    turn: 1,
    store: true,
    spec_id: specId1,
  };
  const settleRes = await fetchLocal(`${base}/v1/speculative-settle?room=${roomSpec}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      'x-personal-owner': 'owner',
    },
    body: JSON.stringify(settlePayload),
  });
  assert.equal(settleRes.status, 200);
  const settleBody = await settleRes.json();
  assert.equal(settleBody.stored, true);
  assert.ok(settleBody.replyId);

  const settleDupRes = await fetchLocal(`${base}/v1/speculative-settle?room=${roomSpec}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerKey}`,
      'content-type': 'application/json',
      'x-personal-owner': 'owner',
    },
    body: JSON.stringify(settlePayload),
  });
  assert.equal(settleDupRes.status, 200);
  const settleDupBody = await settleDupRes.json();
  assert.equal(settleDupBody.idempotent, true, 'duplicate speculative-settle must be idempotent');
  assert.equal(settleDupBody.replyId, settleBody.replyId);
  assert.equal(
    Number(convDb.prepare("SELECT COUNT(*) AS n FROM conversation WHERE session_id=?").get(roomSpec).n),
    beforeSpecTurns + 2,
    'idempotent speculative-settle must insert exactly 1 user+assistant pair (2 rows)',
  );

  const specRecall = profileDb.prepare(
    "SELECT mode, memory_ids, source_ids FROM personal_turn_recall WHERE account_id='personal-owner' AND reply_msg_id=?"
  ).get(settleBody.replyId);
  assert.equal(specRecall.mode, 'model');
  assert.ok(JSON.parse(specRecall.memory_ids).length >= 1, `speculative-settle must preserve recalled memory_ids, got ${specRecall.memory_ids}`);
  assert.ok(JSON.parse(specRecall.source_ids).length >= 1);

  // -------------------------------------------------------------------------
  // 8. Tenant-Level Nickname Lock (Prevents Casual "我叫双阳" Overwrite)
  // -------------------------------------------------------------------------
  // Primary owner already confirmed preferred_address = '川哥' in step 4.
  const ownerBefore = profileDb.prepare("SELECT nickname, preferred_address FROM family_member WHERE account_id='personal-owner'").get();
  assert.equal(ownerBefore.preferred_address, '川哥');

  nextExtractionJson = {
    nickname_change: { value: '双阳', evidence: '你好，我叫双阳' },
  };
  await chatJson(roomA3, '你好，我叫双阳', { ownerHeader: 'owner', turn: 5 });
  for (let i = 0; i < 40; i++) {
    const rej = profileDb.prepare(
      "SELECT rejected FROM extraction_log WHERE account_id='personal-owner' ORDER BY ts DESC, rowid DESC LIMIT 1"
    ).get();
    if (rej?.rejected?.includes('locked_by_preferred_address')) break;
    await wait(25);
  }
  const ownerAfterGuest = profileDb.prepare("SELECT nickname, preferred_address FROM family_member WHERE account_id='personal-owner'").get();
  assert.equal(ownerAfterGuest.nickname, '川哥', 'casual guest self-intro must NOT overwrite locked owner nickname');
  assert.equal(ownerAfterGuest.preferred_address, '川哥');

  // Brand-new Tenant B (empty preferred_address) introducing themselves for the first time initializes & locks nickname!
  nextExtractionJson = {
    nickname_change: { value: '阿杰', evidence: '你好，我叫阿杰' },
  };
  await chatJson(roomB2, '你好，我叫阿杰', { ownerHeader: 'tenant-02', turn: 2 });
  for (let i = 0; i < 40; i++) {
    const row = profileDb.prepare("SELECT nickname, preferred_address FROM family_member WHERE account_id='tenant-02'").get();
    if (row?.nickname === '阿杰') break;
    await wait(25);
  }
  const tenantBAfterInit = profileDb.prepare("SELECT nickname, preferred_address FROM family_member WHERE account_id='tenant-02'").get();
  assert.equal(tenantBAfterInit.nickname, '阿杰');
  assert.equal(tenantBAfterInit.preferred_address, '阿杰');

  // Casual Tier-B self-intro by someone else on Tenant B is now also blocked by the lock!
  nextExtractionJson = {
    nickname_change: { value: '小明', evidence: '你好，我叫小明' },
  };
  await chatJson(roomB2, '你好，我叫小明', { ownerHeader: 'tenant-02', turn: 3 });
  for (let i = 0; i < 40; i++) {
    const rej = profileDb.prepare(
      "SELECT rejected FROM extraction_log WHERE account_id='tenant-02' ORDER BY ts DESC, rowid DESC LIMIT 1"
    ).get();
    if (rej?.rejected?.includes('locked_by_preferred_address')) break;
    await wait(25);
  }
  assert.equal(
    profileDb.prepare("SELECT nickname FROM family_member WHERE account_id='tenant-02'").get().nickname,
    '阿杰',
  );

  // Explicit rename command on Tenant B ('从现在起请叫我杰哥') IS allowed through the lock and updates preferred_address!
  nextExtractionJson = {
    nickname_change: { value: '杰哥', evidence: '从现在起请叫我杰哥' },
  };
  await chatJson(roomB2, '顺便说一下，从现在起请叫我杰哥，我们继续聊刚才的话题', { ownerHeader: 'tenant-02', turn: 4 });
  for (let i = 0; i < 40; i++) {
    const row = profileDb.prepare("SELECT nickname FROM family_member WHERE account_id='tenant-02'").get();
    if (row?.nickname === '杰哥') break;
    await wait(25);
  }
  const tenantBAfterExplicit = profileDb.prepare("SELECT nickname, preferred_address FROM family_member WHERE account_id='tenant-02'").get();
  assert.equal(tenantBAfterExplicit.nickname, '杰哥');
  assert.equal(tenantBAfterExplicit.preferred_address, '杰哥');

  profileDb.close();
  convDb.close();
  console.log('PASS verify-multitenant-memory: all 8 multi-tenant & memory card assertions verified');
} finally {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
}
