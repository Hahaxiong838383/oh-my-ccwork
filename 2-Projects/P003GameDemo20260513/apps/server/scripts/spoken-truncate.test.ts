/**
 * P2 Item 5 打断后实播截断落库 + 记忆防污染 + 双端点乱序幂等回归（2026-12-15）
 * 跑法：NODE_OPTIONS=--experimental-sqlite tsx scripts/spoken-truncate.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SignJWT } from 'jose';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'spoken-truncate-test-'));
process.env.CONVERSATION_DB_PATH = path.join(tmp, 'conversation.db');
process.env.DEVICES_DB_PATH = path.join(tmp, 'devices.db');
process.env.PROFILE_DB_PATH = path.join(tmp, 'profile.db');
process.env.ACCOUNTS_DB_PATH = path.join(tmp, 'accounts.db');
process.env.CONFIG_DB_PATH = path.join(tmp, 'config.db');
process.env.FEEDBACK_DB_PATH = path.join(tmp, 'feedback.db');
process.env.AUTH_JWT_SECRET = 'spoken-truncate-test-secret';
process.env.CUSTOM_LLM_API_KEY = 'custom-llm-test-key';

const { Hono } = await import('hono');
const { conversationStore } = await import('../src/conversation-store.js');
const { deviceRegistryStore } = await import('../src/device-registry-store.js');
const { memoryItemStore } = await import('../src/memory-item-store.js');
const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
const { customLlmRoute } = await import('../src/routes/custom-llm.js');

const SN = 'BJP00326070804800006';
const ACCOUNT = `device-${SN}`;
deviceRegistryStore.add(SN, 'spoken-truncate-test');
deviceRegistryStore.setAccountId(SN, ACCOUNT);

const secret = new TextEncoder().encode(process.env.AUTH_JWT_SECRET);
async function signRoleToken(accountId: string, role: string): Promise<string> {
  return new SignJWT({ accountId, role })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('p003')
    .setAudience('kidshub')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(secret);
}
const workerToken = await signRoleToken('worker-pass', 'device');
const parentToken = await signRoleToken('acct-parent-01', 'parent');
const guestToken = await signRoleToken('acct-guest-01', 'guest');

const app = new Hono();
app.route('/v1', customLlmRoute);

const AUTH_HEADERS = {
  authorization: 'Bearer custom-llm-test-key',
  'content-type': 'application/json',
};

try {
  // 1. 常规长故事被打断：按 turn_key 精确截断，保留原 id、记录完整 generated_text 并保持单调幂等
  {
    const turnKey = `sn-${SN}-1797300001:1`;
    const fullBrain =
      '好的，[[DEV:6]]在遥远的星云深处，有一颗会唱歌的小星球。每天夜晚它都会对着路过的彗星轻轻哼起摇篮曲，直到整片银河都安静下来进入梦乡。';
    const workerGen =
      '在遥远的星云深处，有一颗会唱歌的小星球。每天夜晚它都会对着路过的彗星轻轻哼起摇篮曲，直到整片银河都安静下来进入梦乡。';
    const spoken = '在遥远的星云深处，有一颗会唱歌的小星球。';

    const persisted = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey,
      userText: '给我讲个睡前故事',
      assistantText: fullBrain,
    });
    assert.ok(persisted.assistantMsgId);

    const resp = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300001`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: turnKey,
          user_text: '给我讲个睡前故事',
          spoken_text: spoken,
          generated_text: workerGen,
        }),
      },
    );
    assert.equal(resp.status, 200);
    const json = (await resp.json()) as { ok: boolean; action: string; assistantId?: string };
    assert.equal(json.ok, true);
    assert.equal(json.action, 'truncated');
    assert.equal(json.assistantId, persisted.assistantMsgId);

    const latestAsst = conversationStore.getById(persisted.assistantMsgId!);
    assert.ok(latestAsst);
    assert.equal(latestAsst.text, spoken);
    assert.equal(latestAsst.generated_text, fullBrain);
    assert.equal(latestAsst.interrupted, true);

    // 迟到/重复回调带更长文本绝不反向扩写
    const dup = conversationStore.reconcileInterruptedAssistant({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey,
      userText: '给我讲个睡前故事',
      spokenText: `${spoken}每天夜晚`,
      generatedText: workerGen,
    });
    assert.equal(dup.action, 'unchanged');
    assert.equal(conversationStore.getById(persisted.assistantMsgId!)?.text, spoken);
  }

  // 2. [P1-1] 重复同问同答（25s 前同问同答、3s 前同问且新轮 0 字打断、N+1 同文 user 已先落库）绝不误删或误截旧轮
  {
    const accSame = `${ACCOUNT}-repeat`;
    const sameQ = '讲个故事';
    const sameA = '从前有座山，山里有座庙，庙里有个老和尚在讲故事。';

    const t1 = conversationStore.persistTurnByKey({
      accountId: accSame,
      sessionId: 'rtc',
      turnKey: 'room-r:1',
      userText: sameQ,
      assistantText: sameA,
    });
    // 第二轮同问同答（投机轮未先落库，播了半截打断）
    const r2 = conversationStore.reconcileInterruptedAssistant({
      accountId: accSame,
      sessionId: 'rtc',
      turnKey: 'room-r:2',
      userText: sameQ,
      spokenText: '从前有座山。',
      generatedText: sameA,
      allowInsertIfMissing: true,
    });
    assert.equal(r2.action, 'inserted_interrupted_turn');
    assert.equal(conversationStore.getById(t1.assistantMsgId!)?.text, sameA, '25s 前同问同答旧轮不得被修改');

    // 第三轮同问，0 字未播即打断（尚未落库）
    const r3 = conversationStore.reconcileInterruptedAssistant({
      accountId: accSame,
      sessionId: 'rtc',
      turnKey: 'room-r:3',
      userText: sameQ,
      spokenText: '',
      generatedText: '',
      allowInsertIfMissing: false,
    });
    assert.equal(r3.action, 'already_absent');
    assert.equal(conversationStore.getById(t1.assistantMsgId!)?.text, sameA, '3s 前旧轮不得被 0 字打断误删');
    assert.equal(conversationStore.getById(r2.assistantId!)?.text, '从前有座山。');

    // 第四轮全文已落库，第五轮同文 user 先写入后第四轮截断才到 -> 精准截断第四轮
    const t4 = conversationStore.persistTurnByKey({
      accountId: accSame,
      sessionId: 'rtc',
      turnKey: 'room-r:4',
      userText: sameQ,
      assistantText: sameA,
    });
    conversationStore.persistTurnByKey({
      accountId: accSame,
      sessionId: 'rtc',
      turnKey: 'room-r:5',
      userText: sameQ,
      assistantText: '',
    });
    const r4 = conversationStore.reconcileInterruptedAssistant({
      accountId: accSame,
      sessionId: 'rtc',
      turnKey: 'room-r:4',
      userText: sameQ,
      spokenText: '从前有座山，山里有座庙。',
      generatedText: sameA,
    });
    assert.equal(r4.action, 'truncated');
    assert.equal(conversationStore.getById(t4.assistantMsgId!)?.text, '从前有座山，山里有座庙。');
  }

  // 3. [P1-2] 零字删除与搜索回撤终态单调幂等：已删回复与已回撤问答对绝不被迟到回调复活
  {
    const accMono = `${ACCOUNT}-mono`;
    const p1 = conversationStore.persistTurnByKey({
      accountId: accMono,
      sessionId: 'rtc',
      turnKey: 'room-m:1',
      userText: '天空为什么是蓝色的',
      assistantText: '因为瑞利散射让蓝光向四面八方散开。',
    });
    const del = conversationStore.reconcileInterruptedAssistant({
      accountId: accMono,
      sessionId: 'rtc',
      turnKey: 'room-m:1',
      userText: '天空为什么是蓝色的',
      spokenText: '',
    });
    assert.equal(del.action, 'deleted_unheard');
    assert.equal(conversationStore.getById(p1.assistantMsgId!), null);

    // 迟到回调带非空 spokenText 也绝不复活已 deleted_unheard 的回复
    const latePartial = conversationStore.reconcileInterruptedAssistant({
      accountId: accMono,
      sessionId: 'rtc',
      turnKey: 'room-m:1',
      userText: '天空为什么是蓝色的',
      spokenText: '因为瑞利散射',
      allowInsertIfMissing: true,
    });
    assert.equal(latePartial.action, 'unchanged');
    assert.equal(
      conversationStore.list({ accountId: accMono }).filter((r) => r.turn_key === 'room-m:1' && r.role === 'assistant').length,
      0,
    );

    // 搜索接管回撤后，迟到补写/截断绝不复活问答对
    const p2 = conversationStore.persistTurnByKey({
      accountId: accMono,
      sessionId: 'rtc',
      turnKey: 'room-m:2',
      userText: '故宫明天',
      assistantText: '你想问故宫明天怎么啦？',
    });
    const ret = conversationStore.reconcileInterruptedAssistant({
      accountId: accMono,
      sessionId: 'rtc',
      turnKey: 'room-m:2',
      userText: '故宫明天',
      spokenText: '',
      retractTurn: true,
    });
    assert.equal(ret.action, 'retracted_turn');
    assert.equal(conversationStore.getById(p2.userMsgId!), null);
    assert.equal(conversationStore.getById(p2.assistantMsgId!), null);

    const lateInsert = conversationStore.reconcileInterruptedAssistant({
      accountId: accMono,
      sessionId: 'rtc',
      turnKey: 'room-m:2',
      userText: '故宫明天',
      spokenText: '你想问',
      allowInsertIfMissing: true,
    });
    assert.equal(lateInsert.action, 'unchanged');
    const latePersist = conversationStore.persistTurnByKey({
      accountId: accMono,
      sessionId: 'rtc',
      turnKey: 'room-m:2',
      userText: '故宫明天',
      assistantText: '你想问故宫明天怎么啦？',
    });
    assert.equal(latePersist.persisted, false);
    assert.equal(latePersist.terminalBlocked, true);
    assert.equal(conversationStore.list({ accountId: accMono }).filter((r) => r.turn_key === 'room-m:2').length, 0);
  }

  // 4. [P1-3] 未播承诺绝不残留在长期记忆 memory_item 中（先入库后截断自动回撤）
  {
    const turnKey = `sn-${SN}-1797300099:1`;
    const full = '你好。我答应你明天讲恐龙故事。';
    const persisted = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey,
      userText: '你好呀',
      assistantText: full,
    });
    const items = [
      {
        type: 'promise' as const,
        content: '明天讲恐龙故事',
        subject: 'xiaoke',
        due_text: '明天',
        source_role: 'assistant',
        source_quote: '我答应你明天讲恐龙故事',
        session_id: 'rtc',
      },
    ];
    attachSourceIds(ACCOUNT, items, [
      { role: 'user', content: '你好呀', id: persisted.userMsgId },
      { role: 'assistant', content: full, id: persisted.assistantMsgId },
    ]);
    assert.equal(items[0]!.source_msg_id, persisted.assistantMsgId);
    assert.equal(memoryItemStore.addItems(ACCOUNT, items), 1);
    assert.equal(memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天讲恐龙故事'), true);

    // 孩子在「你好。」之后即打断，未听到后面的承诺 -> HTTP spoken-truncate 同步软撤回该未播承诺
    const resp = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300099`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: turnKey,
          user_text: '你好呀',
          spoken_text: '你好。',
          generated_text: full,
        }),
      },
    );
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as { action: string; retractedMemory: number };
    assert.equal(body.action, 'truncated');
    assert.equal(body.retractedMemory, 1);
    assert.equal(
      memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天讲恐龙故事'),
      false,
      '未播出的小可承诺必须被软撤回，不得保留为活跃约定',
    );

    // 4b. 并发反向时序：spoken-truncate 在 extractAndPersist 异步等待抽取 LLM 返回期间完成截断，
    //     抽取返回后必须对照 conversation.db 最新实播正文二次校验证据，拒绝未播承诺入库
    const turnKeyFlight = `sn-${SN}-1797300100:1`;
    const fullFlight = '好的。我答应你周五讲太空探险故事。';
    const pFlight = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: turnKeyFlight,
      userText: '好的呀',
      assistantText: fullFlight,
    });
    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    globalThis.fetch = (async () => {
      // 在抽取 LLM 返回前，模拟用户打断把实播文本截断为「好的。」
      conversationStore.reconcileInterruptedAssistant({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: turnKeyFlight,
        userText: '好的呀',
        spokenText: '好的。',
        generatedText: fullFlight,
      });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  promises: [
                    {
                      by: 'xiaoke',
                      content: '周五讲太空探险故事',
                      evidence: '我答应你周五讲太空探险故事',
                      due_text: '周五',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      await extractAndPersist(
        ACCOUNT,
        [
          { role: 'user', content: '好的呀', id: pFlight.userMsgId },
          { role: 'assistant', content: fullFlight, id: pFlight.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
    assert.equal(
      memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '周五讲太空探险故事'),
      false,
      '在途抽取返回时若原消息已截断，未播出的承诺严禁写入 memory_item',
    );
  }

  // 5. [P1-4 & P2-3] 双端点 HTTP 乱序到达（spoken-truncate 先到、speculative-persist 后到）：严格只留 2 行且 user 在 assistant 前
  {
    const room = `sn-${SN}-1797300200`;
    const turnKey = `${room}:1`;
    const rTrunc = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room}`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: turnKey,
          user_text: '现在几点了',
          spoken_text: '现在',
          generated_text: '现在是上午八点。',
          turn_ts_ms: Date.now(),
          allow_insert_if_missing: true,
        }),
      },
    );
    assert.equal(rTrunc.status, 200);

    const rSpec = await app.request(
      `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room}`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: turnKey,
          user_text: '现在几点了',
          assistant_text: '现在是上午八点。',
          history: [],
        }),
      },
    );
    assert.equal(rSpec.status, 200);
    const specJson = (await rSpec.json()) as { ok: boolean; persisted: boolean };
    assert.equal(specJson.ok, true);
    assert.equal(specJson.persisted, false);

    const ordered = conversationStore
      .list({ accountId: ACCOUNT, limit: 20 })
      .filter((r) => r.turn_key === turnKey)
      .reverse();
    assert.equal(ordered.length, 2, '乱序双回调严禁产生四行重复记录');
    assert.equal(ordered[0]!.role, 'user');
    assert.equal(ordered[0]!.text, '现在几点了');
    assert.equal(ordered[1]!.role, 'assistant');
    assert.equal(ordered[1]!.text, '现在');
    assert.equal(ordered[1]!.generated_text, '现在是上午八点。');
  }

  // 6. [P2-4] 吐槽模式排除轮：打断补写不得把吐槽对话写进 conversation.db
  {
    const fbKey = `sn-${SN}-1797300300:1`;
    conversationStore.markTurnExcludedFeedback(ACCOUNT, fbKey);
    const res = conversationStore.reconcileInterruptedAssistant({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: fbKey,
      userText: '我要吐槽一下声音太小',
      spokenText: '收到你的吐槽啦',
      allowInsertIfMissing: true,
    });
    assert.equal(res.action, 'unchanged');
    assert.equal(conversationStore.list({ accountId: ACCOUNT }).filter((r) => r.turn_key === fbKey).length, 0);
  }

  // 7. 鉴权与身份边界矩阵：缺 Bearer、parent/guest 非设备身份伪造 sn- 房名、非 sn- 房间、缺 turn_key 一律拦截
  {
    const noAuth = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ turn_key: 'k1', user_text: '你好', spoken_text: '' }),
    });
    assert.equal(noAuth.status, 401);

    for (const badTok of [parentToken, guestToken, 'invalid.jwt.token']) {
      const r1 = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(badTok)}&room=sn-${SN}-1`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ turn_key: 'k1', user_text: '你好', spoken_text: '' }),
      });
      assert.equal(r1.status, 401, 'spoken-truncate: 非 device 角色 JWT 即使携带合法 sn- 房名也必须 401 拒绝');

      const r2 = await app.request(`/v1/internal/speculative-persist?token=${encodeURIComponent(badTok)}&room=sn-${SN}-1`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ turn_key: 'k1', user_text: '你好', assistant_text: '你好呀' }),
      });
      assert.equal(r2.status, 401, 'speculative-persist: 非 device 角色 JWT 即使携带合法 sn- 房名也必须 401 拒绝');

      // /v1/chat/completions: parent/guest 伪造 sn- 设备房名不得路由到设备账号、不得落设备对话库
      const beforeCount = conversationStore.list({ accountId: ACCOUNT, limit: 200 }).length;
      const r3 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(badTok)}&room=sn-${SN}-1`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': 'spoof-chat-k1' },
        body: JSON.stringify({ messages: [{ role: 'user', content: '现在几点了' }] }),
      });
      assert.equal(r3.status, 200);
      await r3.text();
      assert.equal(
        conversationStore.list({ accountId: ACCOUNT, limit: 200 }).length,
        beforeCount,
        'chat/completions: 非 device token 伪造 sn- 房名严禁落入该设备 conversation.db',
      );
    }

    // P1-D: 台账查询抛异常时 resolveDeviceIdentity 必须 fail-closed 返回 null，绝不回退到原 token 账号
    const { resolveDeviceIdentity } = await import('../src/device-brain-prompt.js');
    const origGet = deviceRegistryStore.get.bind(deviceRegistryStore);
    (deviceRegistryStore as unknown as { get: typeof deviceRegistryStore.get }).get = () => {
      throw new Error('simulated sqlite busy');
    };
    try {
      assert.equal(
        resolveDeviceIdentity({ accountId: 'worker-fallback-acct', role: 'device' }, `sn-${SN}-1`),
        null,
        '台账异常时严禁回退到 worker 通行证原账号',
      );
    } finally {
      (deviceRegistryStore as unknown as { get: typeof deviceRegistryStore.get }).get = origGet;
    }

    const probeRoom = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=probe-123`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({ turn_key: 'k1', user_text: '你好', spoken_text: '' }),
    });
    assert.equal(probeRoom.status, 401);

    const probeSpec = await app.request(`/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=probe-123`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({ turn_key: 'k1', user_text: '你好', assistant_text: '你好呀' }),
    });
    assert.equal(probeSpec.status, 401);

    const noTurnKey = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1`, {
      method: 'POST',
      headers: AUTH_HEADERS,
      body: JSON.stringify({ user_text: '你好', spoken_text: '' }),
    });
    assert.equal(noTurnKey.status, 400);
  }

  // 8. [P1-A & P2-E] 短 quote 未播承诺阻断、未播故事误销账旧承诺拦截与回滚、软撤承诺下一轮完整说出重新激活
  {
    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 8a. 短 quote 穿透拦截（全文="我答应你明天讲故事"，实播="我答应你"，抽取返回短 evidence="我答应你"）
      const tkShort = `sn-${SN}-1797300401:1`;
      const pShort = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkShort,
        userText: '明天能讲故事吗',
        assistantText: '我答应你明天讲故事。',
      });
      globalThis.fetch = (async () => {
        conversationStore.reconcileInterruptedAssistant({
          accountId: ACCOUNT,
          sessionId: 'rtc',
          turnKey: tkShort,
          userText: '明天能讲故事吗',
          spokenText: '我答应你',
          generatedText: '我答应你明天讲故事。',
        });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'xiaoke',
                        content: '明天讲故事',
                        evidence: '我答应你',
                        due_text: '明天',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;
      await extractAndPersist(
        ACCOUNT,
        [
          { role: 'user', content: '明天能讲故事吗', id: pShort.userMsgId },
          { role: 'assistant', content: '我答应你明天讲故事。', id: pShort.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天讲故事'),
        false,
        '短证据「我答应你」不得让未播出的「明天讲故事」穿透入库',
      );

      // 8b. Case B（先入库再打断）+ P2-E（软撤后下一轮真正完整说出相同承诺必须重新激活）
      const tkCaseB = `sn-${SN}-1797300402:1`;
      const pCaseB = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkCaseB,
        userText: '周末能讲海盗故事吗',
        assistantText: '我答应你周末讲海盗故事。',
      });
      memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '周末讲海盗故事',
          subject: 'xiaoke',
          due_text: '周末',
          source_role: 'assistant',
          source_quote: '我答应你',
          source_msg_id: pCaseB.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '周末讲海盗故事'),
        true,
      );
      const rTruncB = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300402`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkCaseB,
            user_text: '周末能讲海盗故事吗',
            spoken_text: '我答应你',
            generated_text: '我答应你周末讲海盗故事。',
          }),
        },
      );
      assert.equal(rTruncB.status, 200);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '周末讲海盗故事'),
        false,
        'Case B: 实播仅「我答应你」时，已入库的未播承诺必须被软撤回',
      );

      // P2-E: 下一轮小可真正完整说出了同一承诺「周末讲海盗故事」→ 必须成功重新激活为 active!
      const tkRecommit = `sn-${SN}-1797300403:1`;
      const pRecommit = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkRecommit,
        userText: '再确认一下周末海盗故事',
        assistantText: '放心吧，我答应你周末讲海盗故事！',
      });
      const addedRecommit = memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '周末讲海盗故事',
          subject: 'xiaoke',
          due_text: '周末',
          source_role: 'assistant',
          source_quote: '我答应你周末讲海盗故事',
          source_msg_id: pRecommit.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      assert.equal(addedRecommit, 1, '软撤承诺在新一轮完整说出后必须重新激活计数 +1');
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '周末讲海盗故事'),
        true,
        '软撤承诺重新完整承诺后必须恢复为 active',
      );

      // 8c. 未播故事误触发旧承诺兑现（resolved_promise_ids: ["p1"]）：飞行中拦截（Case A）+ 先销账后打断回滚（Case B）
      const activePirate = memoryItemStore.listActivePromises(ACCOUNT).find((p) => p.content === '周末讲海盗故事')!;
      assert.ok(activePirate);
      const tkResolveA = `sn-${SN}-1797300404:1`;
      const fullStory = '好呀。从前在大海上有一艘勇敢的小海盗船，船长带着大家去寻找神秘宝藏，最后平安归来。';
      const pResolveA = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkResolveA,
        userText: '快讲海盗故事',
        assistantText: fullStory,
      });
      const pirateIdx = memoryItemStore.listActivePromises(ACCOUNT).findIndex((p) => p.id === activePirate.id) + 1;
      globalThis.fetch = (async () => {
        conversationStore.reconcileInterruptedAssistant({
          accountId: ACCOUNT,
          sessionId: 'rtc',
          turnKey: tkResolveA,
          userText: '快讲海盗故事',
          spokenText: '好呀。',
          generatedText: fullStory,
        });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    resolved_promise_ids: [`p${pirateIdx}`],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;
      await extractAndPersist(
        ACCOUNT,
        [
          { role: 'user', content: '快讲海盗故事', id: pResolveA.userMsgId },
          { role: 'assistant', content: fullStory, id: pResolveA.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === activePirate.id),
        true,
        'Case A: 仅播「好呀。」即被打断时，绝不得将旧讲故事承诺误标为 resolved',
      );

      // Case B: 先按完整播出销账了旧承诺，随后 spoken-truncate 到达报告实际只播了「好呀。」→ 必须自动恢复为 active!
      const tkResolveB = `sn-${SN}-1797300405:1`;
      const pResolveB = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkResolveB,
        userText: '现在讲海盗故事吧',
        assistantText: fullStory,
      });
      assert.equal(
        memoryItemStore.resolvePromisesByIds(ACCOUNT, [activePirate.id], 'extractor', {
          userMsgId: pResolveB.userMsgId,
          assistantMsgId: pResolveB.assistantMsgId,
        }),
        1,
      );
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === activePirate.id),
        false,
      );
      const rUnresolve = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300405`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkResolveB,
            user_text: '现在讲海盗故事吧',
            spoken_text: '好呀。',
            generated_text: fullStory,
          }),
        },
      );
      assert.equal(rUnresolve.status, 200);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === activePirate.id),
        true,
        'Case B: 先销账后收到截断为「好呀。」回调时，必须把被误销账的旧承诺恢复为 active',
      );
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 9. [P1-C] conversation.db 与 profile.db 跨库补偿重试一致性：首次 profile.db 抛错 500，相同请求重试必须继续完成记忆撤回
  {
    const tkRetry = `sn-${SN}-1797300501:1`;
    const pRetry = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkRetry,
      userText: '答应我一件事',
      assistantText: '好的，我答应你明天教你折纸飞机。',
    });
    memoryItemStore.addItems(ACCOUNT, [
      {
        type: 'promise',
        content: '明天教你折纸飞机',
        subject: 'xiaoke',
        due_text: '明天',
        source_role: 'assistant',
        source_quote: '我答应你明天教你折纸飞机',
        source_msg_id: pRetry.assistantMsgId,
        session_id: 'rtc',
      },
    ]);

    const origRetract = memoryItemStore.retractBySourceMsgIds.bind(memoryItemStore);
    let failOnce = true;
    (memoryItemStore as unknown as { retractBySourceMsgIds: typeof memoryItemStore.retractBySourceMsgIds }).retractBySourceMsgIds =
      (...args) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('SQLITE_BUSY: simulated profile.db lock');
        }
        return origRetract(...args);
      };
    try {
      const payload = JSON.stringify({
        turn_key: tkRetry,
        user_text: '答应我一件事',
        spoken_text: '',
        generated_text: '好的，我答应你明天教你折纸飞机。',
      });
      // 第 1 次：conversation.db 已提交 deleted_unheard 并清空 assistant_msg_id，但 profile.db 失败返回 500
      const r1 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300501`,
        { method: 'POST', headers: AUTH_HEADERS, body: payload },
      );
      assert.equal(r1.status, 500);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天教你折纸飞机'),
        true,
        '首次 profile.db 异常后记忆尚未撤回',
      );

      // 第 2 次（相同请求重试）：虽然 conversation 账本 action=unchanged，但未 ack 的跨库补偿必须继续执行并撤回记忆！
      const r2 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300501`,
        { method: 'POST', headers: AUTH_HEADERS, body: payload },
      );
      assert.equal(r2.status, 200);
      const j2 = (await r2.json()) as { action: string; retractedMemory: number };
      assert.equal(j2.action, 'unchanged');
      assert.equal(j2.retractedMemory, 1, '重试必须利用保留的 last_assistant_msg_id 完成未竟的记忆撤回');
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天教你折纸飞机'),
        false,
      );
    } finally {
      (memoryItemStore as unknown as { retractBySourceMsgIds: typeof memoryItemStore.retractBySourceMsgIds }).retractBySourceMsgIds =
        origRetract;
    }
  }

  // 10. [P2-B, P2-C, P2-D, P2-G] 迟到完整生成文本升级、user-only 补写保序、真实吐槽投机消费清理、非法键校验与副作用幂等
  {
    // 10a. P2-B: 流式短片段先到，完整生成文本后到 → generated_text 必须升级为完整生成文本
    const tkUpgrade = `sn-${SN}-1797300601:1`;
    conversationStore.reconcileInterruptedAssistant({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkUpgrade,
      userText: '讲个故事',
      spokenText: '你好。',
      generatedText: '你好。我答应你',
      allowInsertIfMissing: true,
    });
    const up1 = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkUpgrade,
      userText: '讲个故事',
      assistantText: '你好。我答应你明天讲故事。',
    });
    assert.equal(up1.shouldRunSideEffects, true, '首次完成结算应允许触发一次抽取');
    const up2 = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkUpgrade,
      userText: '讲个故事',
      assistantText: '你好。我答应你明天讲故事。',
    });
    assert.equal(up2.shouldRunSideEffects, false, '重复持久化调用不得再次触发抽取/onboarding 副作用');
    const upRows = conversationStore
      .list({ accountId: ACCOUNT, limit: 20 })
      .filter((r) => r.turn_key === tkUpgrade)
      .reverse();
    assert.equal(upRows.length, 2);
    assert.equal(upRows[1]!.text, '你好。');
    assert.equal(upRows[1]!.generated_text, '你好。我答应你明天讲故事。', '迟到完整全文必须升级覆盖流式短片段');

    // 10b. P2-C: user-only 行先写入（ts=now），随后补写较早 turnTsMs 的 partial assistant → 顺序绝不倒置
    const tkOrder = `sn-${SN}-1797300602:1`;
    conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkOrder,
      userText: '先有用户行',
      assistantText: '',
    });
    conversationStore.reconcileInterruptedAssistant({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkOrder,
      userText: '先有用户行',
      spokenText: '后补助手半句',
      generatedText: '后补助手半句完整版。',
      turnTsMs: Date.now() - 5_000,
    });
    const ordRows = conversationStore
      .list({ accountId: ACCOUNT, limit: 20 })
      .filter((r) => r.turn_key === tkOrder)
      .reverse();
    assert.equal(ordRows.length, 2);
    assert.equal(ordRows[0]!.role, 'user');
    assert.equal(ordRows[1]!.role, 'assistant');

    // 10c. P2-D + P1-07 Round-5: 真实 armFeedback 经投机预热请求(/chat/completions X-Xiaoke-Speculative:1 + X-Xiaoke-Spec-Id)
    //      绑定代次后，由 speculative-persist 凭 spec_req_id / feedback_gen 精确核销并清理账本 generated_text 残留
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');
    const tkFbSpec = `sn-${SN}-1797300603:1`;
    const specReqFb = `spec-${SN}-1797300603-1`;
    const armedGen10c = armFeedback(ACCOUNT);
    const prevProvider10c = process.env.LLM_PROVIDER;
    const prevKey10c = process.env.DEEPSEEK_API_KEY;
    const origFetch10c = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    globalThis.fetch = (async () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"收到你的吐槽啦，小可记下来了！"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )) as typeof fetch;
    let specHeaderGen10c: string | null = null;
    try {
      const specWarmResp = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300603`,
        {
          method: 'POST',
          headers: {
            ...AUTH_HEADERS,
            'x-xiaoke-speculative': '1',
            'x-xiaoke-spec-id': specReqFb,
          },
          body: JSON.stringify({
            model: 'xiaoke-ark',
            messages: [{ role: 'user', content: '吐槽一下今天语速有点快' }],
          }),
        },
      );
      assert.equal(specWarmResp.status, 200);
      specHeaderGen10c = specWarmResp.headers.get('x-xiaoke-feedback-gen');
      await specWarmResp.text();
    } finally {
      globalThis.fetch = origFetch10c;
      if (prevProvider10c === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider10c;
      if (prevKey10c === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey10c;
    }
    assert.equal(specHeaderGen10c, String(armedGen10c), '投机预热响应头必须携带发起时刻绑定的吐槽代次');
    assert.equal(peekFeedbackArmGen(ACCOUNT), armedGen10c, '投机预热阶段只绑定不提前核销吐槽开关');

    const fbSpecResp = await app.request(
      `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300603`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tkFbSpec,
          spec_req_id: specReqFb,
          user_text: '吐槽一下今天语速有点快',
          assistant_text: '收到你的吐槽啦，小可记下来了！',
          history: [],
        }),
      },
    );
    assert.equal(fbSpecResp.status, 200);
    const fbSpecJson = (await fbSpecResp.json()) as { persisted: boolean; reason?: string };
    assert.equal(fbSpecJson.persisted, false);
    assert.equal(fbSpecJson.reason, 'feedback');
    assert.equal(
      conversationStore.list({ accountId: ACCOUNT, limit: 50 }).filter((r) => r.turn_key === tkFbSpec).length,
      0,
      '投机命中的吐槽轮严禁落入 conversation.db',
    );
    assert.ok(
      feedbackStore.list(ACCOUNT).some((f) => f.text.includes('吐槽一下今天语速有点快')),
      '投机命中的吐槽轮必须写入 feedbackStore',
    );

    // 已有账本（含 generated_text）转 excluded_feedback 时必须清空 generated_text 残留
    const tkFbClean = `sn-${SN}-1797300604:1`;
    conversationStore.reconcileInterruptedAssistant({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkFbClean,
      userText: '旧吐槽草稿',
      spokenText: '半句',
      generatedText: '半句加未播敏感吐槽回应。',
      allowInsertIfMissing: true,
    });
    conversationStore.markTurnExcludedFeedback(ACCOUNT, tkFbClean);
    const afterFbClean = conversationStore.reconcileInterruptedAssistant({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkFbClean,
      userText: '旧吐槽草稿',
      spokenText: '半句',
    });
    assert.equal(afterFbClean.effectiveGeneratedText, null, '转 excluded_feedback 后账本不得残留 generated_text');

    // 10d. P2-G: 超长非法 turn_key 在 HTTP 入口返回 400；直接调 store 层也会确定性哈希去重绝不产生四行
    const overlongKey = 'k'.repeat(220);
    const badHttp1 = await app.request(
      `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300605`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ turn_key: overlongKey, user_text: '你好', assistant_text: '你好呀' }),
      },
    );
    assert.equal(badHttp1.status, 400);
    const badHttp2 = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300605`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ turn_key: overlongKey, user_text: '你好', spoken_text: '' }),
      },
    );
    assert.equal(badHttp2.status, 400);

    const beforeOverlong = conversationStore.list({ accountId: ACCOUNT, limit: 500 }).length;
    const d1 = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: overlongKey,
      userText: '超长键测试问',
      assistantText: '超长键测试答',
    });
    const d2 = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: overlongKey,
      userText: '超长键测试问',
      assistantText: '超长键测试答',
    });
    assert.equal(d1.persisted, true);
    assert.equal(d2.persisted, false, '直接调 store 传入超长非空键也必须去重，绝不退回无键产生四行');
    assert.equal(conversationStore.list({ accountId: ACCOUNT, limit: 500 }).length - beforeOverlong, 2);

    // 10e. P2-05: JSON 数字 turn_key: 123 在 HTTP 入口必须返回 400；直接调 store 层也绝不降级为空键产生四行
    const numHttp1 = await app.request(
      `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300606`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ turn_key: 123, user_text: '你好', assistant_text: '你好呀' }),
      },
    );
    assert.equal(numHttp1.status, 400);
    const numHttp2 = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300606`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ turn_key: 123, user_text: '你好', spoken_text: '' }),
      },
    );
    assert.equal(numHttp2.status, 400);
  }

  // 11. [P1-01, P1-02, P1-03, P2-03] 缺失核心宾语/仅报幕拦截、无 id 陈旧/吐槽历史防复活、交错撤回与销账优先级、迟到全文升级重校记忆
  {
    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 11a. P1-01: 承诺「明天讲故事」，实播「我答应你明天讲」（缺核心宾语「故事」）→ 必须撤回，不得保留为 active!
      const tkMissObj = `sn-${SN}-1797300701:1`;
      const pMissObj = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkMissObj,
        userText: '明天讲什么',
        assistantText: '我答应你明天讲故事。',
      });
      memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '明天讲故事',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '我答应你明天讲',
          source_msg_id: pMissObj.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      const rMissObj = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300701`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkMissObj,
            user_text: '明天讲什么',
            spoken_text: '我答应你明天讲',
            generated_text: '我答应你明天讲故事。',
          }),
        },
      );
      assert.equal(rMissObj.status, 200);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天讲故事'),
        false,
        'P1-01: 实播「我答应你明天讲」缺失核心宾语「故事」，必须软撤回',
      );

      // 11b. P1-02: 第 N+1 轮携带无 id 的陈旧完整历史或吐槽历史发起抽取 → 绝不得复活已撤承诺或把吐槽承诺入库！
      const tkNext = `sn-${SN}-1797300702:1`;
      const pNext = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkNext,
        userText: '今天天气真不错',
        assistantText: '是呀，阳光暖洋洋的。',
      });
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const bodyStr = String(init?.body ?? '');
        assert.equal(bodyStr.includes('我答应你明天讲故事。'), false, '陈旧未截断历史不得进入抽取 prompt');
        assert.equal(bodyStr.includes('吐槽里的假承诺'), false, '未落可信库的吐槽历史不得进入抽取 prompt');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      { by: 'xiaoke', content: '明天讲故事', evidence: '阳光暖洋洋的', due_text: '' },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;
      await extractAndPersist(
        ACCOUNT,
        [
          { role: 'user', content: '明天讲什么' },
          { role: 'assistant', content: '我答应你明天讲故事。' }, // 无 id 的旧未截断历史
          { role: 'user', content: '我要吐槽' },
          { role: 'assistant', content: '我答应你吐槽里的假承诺。' }, // 无 id 的吐槽历史
          { role: 'user', content: '今天天气真不错', id: pNext.userMsgId },
          { role: 'assistant', content: '是呀，阳光暖洋洋的。', id: pNext.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      // 即使直接尝试用空 source_msg_id 调用 addItems，也不得复活已撤回承诺
      const revivedEmpty = memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '明天讲故事',
          subject: 'xiaoke',
          source_role: 'assistant',
          source_quote: '我答应你明天讲故事',
          source_msg_id: '',
        },
      ]);
      assert.equal(revivedEmpty, 0, 'P1-02: 空 source_msg_id 严禁重新激活已撤回条目');

      // 11c. P1-01(报幕不销账) + P2-03(迟到全文升级递增 state_seq 重新补偿)
      const pirate = memoryItemStore.listActivePromises(ACCOUNT).find((p) => p.content === '周末讲海盗故事')!;
      assert.ok(pirate, '周末讲海盗故事应仍为 active');
      const tkPreamble = `sn-${SN}-1797300703:1`;
      const preambleSpoken = '好的，我这就给你讲海盗故事。';
      const preambleFull = '好的，我这就给你讲海盗故事。从前在大海上有一艘勇敢的小海盗船，船长带着大家去寻找神秘宝藏。';
      const pPreamble = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkPreamble,
        userText: '讲海盗故事',
        assistantText: preambleFull,
      });
      memoryItemStore.resolvePromisesByIds(ACCOUNT, [pirate.id], 'extractor', {
        userMsgId: pPreamble.userMsgId,
        assistantMsgId: pPreamble.assistantMsgId,
      });
      const rPreamble = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300703`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkPreamble,
            user_text: '讲海盗故事',
            spoken_text: preambleSpoken,
            generated_text: preambleFull,
          }),
        },
      );
      assert.equal(rPreamble.status, 200);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === pirate.id),
        true,
        'P1-01: 仅播出报幕句「好的，我这就给你讲海盗故事。」绝不得销账承诺，必须恢复为 active',
      );

      // P2-03: 先收到短流式片段截断（当时实播 34 字 > 短片段一半，暂满足 ≥50%），随后迟到完整长文升级（34 字 < 120 字的 50%）→ 必须重新递增 state_seq 恢复承诺！
      const tkUpgradeMem = `sn-${SN}-1797300704:1`;
      const midSpoken = '从前在大海上有一艘勇敢的小海盗船正在乘风破浪向前航行去寻宝啦哈哈哈。'; // >30字实质内容
      const shortStreamed = midSpoken + '船长说'; // 37字，34*2 >= 37
      const longFull = midSpoken + '船长带着大家穿过了迷雾森林、跨越了暴风海峡、解开了古老星盘的三个谜题，最后终于在月亮岛找到了宝藏并安全回家。'; // >90字，34*2 < 90!
      const pUpMem = conversationStore.reconcileInterruptedAssistant({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkUpgradeMem,
        userText: '继续讲海盗',
        spokenText: midSpoken,
        generatedText: shortStreamed,
        allowInsertIfMissing: true,
      });
      memoryItemStore.resolvePromisesByIds(ACCOUNT, [pirate.id], 'extractor', {
        userMsgId: pUpMem.userId,
        assistantMsgId: pUpMem.assistantId,
      });
      assert.equal(memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === pirate.id), false);
      const rLateFull = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300704`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkUpgradeMem,
            user_text: '继续讲海盗',
            assistant_text: longFull,
            history: [],
          }),
        },
      );
      assert.equal(rLateFull.status, 200);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === pirate.id),
        true,
        'P2-03: 迟到完整生成全文升级后使实播占比跌破 50%，必须递增 state_seq 重新回滚误销账承诺',
      );

      // 11d. P1-03: A 轮建立承诺 -> B 轮标 resolved -> A 轮迟到截断 -> B 轮随后截断 -> 已失去 A 来源证据的承诺必须保持 retracted，严禁复活！
      const tkTurnA = `sn-${SN}-1797300705:1`;
      const pTurnA = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkTurnA,
        userText: '答应讲企鹅故事',
        assistantText: '好呀，我答应你明天讲企鹅故事。',
      });
      memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '明天讲企鹅故事',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '我答应你明天讲企鹅故事',
          source_msg_id: pTurnA.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      const penguin = memoryItemStore.listActivePromises(ACCOUNT).find((p) => p.content === '明天讲企鹅故事')!;
      assert.ok(penguin);

      const tkTurnB = `sn-${SN}-1797300706:1`;
      const pTurnB = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkTurnB,
        userText: '讲企鹅吧',
        assistantText: '好呀。南极有一只可爱的小企鹅每天练习滑冰，最后赢得了冠军。',
      });
      memoryItemStore.resolvePromisesByIds(ACCOUNT, [penguin.id], 'extractor', {
        userMsgId: pTurnB.userMsgId,
        assistantMsgId: pTurnB.assistantMsgId,
      });

      // A 轮迟到截断（此时 penguin 状态为 resolved）
      const rTruncA = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300705`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkTurnA,
            user_text: '答应讲企鹅故事',
            spoken_text: '好呀。',
            generated_text: '好呀，我答应你明天讲企鹅故事。',
          }),
        },
      );
      assert.equal(rTruncA.status, 200);

      // B 轮随后截断为「好呀。」
      const rTruncB = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300706`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkTurnB,
            user_text: '讲企鹅吧',
            spoken_text: '好呀。',
            generated_text: '好呀。南极有一只可爱的小企鹅每天练习滑冰，最后赢得了冠军。',
          }),
        },
      );
      assert.equal(rTruncB.status, 200);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === penguin.id),
        false,
        'P1-03: 原始来源 A 已截断失效的承诺，在 B 轮兑现回滚后严禁重新激活为 active',
      );
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 12. [P1-07, P1-08, P2-04] 吐槽代次跨 60s 投机结算、旧轮迟到截断不抢新吐槽开关、SQLITE_BUSY 重试不泄漏及投机持久化 500 阻断副作用
  {
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');

    // 12a. P1-07 Path 2: 普通旧轮迟到 spoken-truncate 晚于新一次 armFeedback 到达 → 绝不抢走新吐槽开关！
    const tkOldNormal = `sn-${SN}-1797300801:1`;
    conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkOldNormal,
      userText: '普通旧问题',
      assistantText: '普通旧回答第一句。普通旧回答第二句。',
    });
    const newGen = armFeedback(ACCOUNT);
    const rLateOld = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300801`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tkOldNormal,
          user_text: '普通旧问题',
          spoken_text: '普通旧回答第一句。',
          generated_text: '普通旧回答第一句。普通旧回答第二句。',
        }),
      },
    );
    assert.equal(rLateOld.status, 200);
    const jLateOld = (await rLateOld.json()) as { action: string };
    assert.equal(jLateOld.action, 'truncated', '普通旧轮必须正常截断而非被当成吐槽删除');
    assert.equal(peekFeedbackArmGen(ACCOUNT), newGen, '普通旧轮迟到截断严禁消费下一轮的新吐槽开关');

    // 12b. P1-07 Path 1 & Path 3: 绑定 feedback_gen 后即使超过 60s TTL，且首次写墓碑 SQLITE_BUSY 500，重试仍 100% 排除不落会话库！
    const origNow = Date.now;
    const origMarkFb = conversationStore.markTurnExcludedFeedback.bind(conversationStore);
    let failFbOnce = true;
    (conversationStore as unknown as { markTurnExcludedFeedback: typeof conversationStore.markTurnExcludedFeedback }).markTurnExcludedFeedback =
      (...args) => {
        if (failFbOnce) {
          failFbOnce = false;
          throw new Error('SQLITE_BUSY: simulated feedback tombstone lock');
        }
        return origMarkFb(...args);
      };
    try {
      // 模拟已过 61 秒（超过 60s TTL），但请求携带开始时绑定的 feedback_gen: newGen
      Date.now = () => origNow() + 61_000;
      const tkFb61 = `sn-${SN}-1797300802:1`;
      const fbPayload = JSON.stringify({
        turn_key: tkFb61,
        user_text: '第59秒开口的吐槽',
        assistant_text: '收到吐槽回应。',
        feedback_gen: newGen,
        history: [],
      });
      const rFb1 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300802`,
        { method: 'POST', headers: AUTH_HEADERS, body: fbPayload },
      );
      assert.equal(rFb1.status, 500, '首次写排除墓碑 SQLITE_BUSY 必须返回 500 而不提前丢弃代次');

      const rFb2 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300802`,
        { method: 'POST', headers: AUTH_HEADERS, body: fbPayload },
      );
      assert.equal(rFb2.status, 200);
      const jFb2 = (await rFb2.json()) as { persisted: boolean; memory_excluded: boolean; reason?: string };
      assert.equal(jFb2.persisted, false);
      assert.equal(jFb2.memory_excluded, true);
      assert.equal(jFb2.reason, 'feedback');
      assert.equal(
        conversationStore.list({ accountId: ACCOUNT, limit: 50 }).filter((r) => r.turn_key === tkFb61).length,
        0,
        '跨 60s + 重试后的吐槽轮严禁泄漏进 conversation.db',
      );
    } finally {
      Date.now = origNow;
      (conversationStore as unknown as { markTurnExcludedFeedback: typeof conversationStore.markTurnExcludedFeedback }).markTurnExcludedFeedback =
        origMarkFb;
    }

    // 12c. P1-08: speculative-persist 发生 SQLITE_BUSY 时必须返回 500 且绝不触发无来源记忆抽取
    const origPersist = conversationStore.persistTurnByKey.bind(conversationStore);
    const origFetch = globalThis.fetch;
    let extractFetchCalls = 0;
    globalThis.fetch = (async () => {
      extractFetchCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    (conversationStore as unknown as { persistTurnByKey: typeof conversationStore.persistTurnByKey }).persistTurnByKey =
      () => {
        throw new Error('SQLITE_BUSY: persistTurnByKey failed');
      };
    try {
      const rBusy = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300803`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: `sn-${SN}-1797300803:1`,
            user_text: '我最喜欢恐龙',
            assistant_text: '恐龙真酷呀！',
            history: [],
          }),
        },
      );
      assert.equal(rBusy.status, 500, 'P1-08: 投机持久化失败必须返回 500 供 Worker 重试');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(extractFetchCalls, 0, 'P1-08: 持久化失败时严禁触发无来源 onboarding / 记忆抽取');
    } finally {
      (conversationStore as unknown as { persistTurnByKey: typeof conversationStore.persistTurnByKey }).persistTurnByKey =
        origPersist;
      globalThis.fetch = origFetch;
    }
  }

  // 13. [Round-5 Codex 反例回归集] 逐条覆盖 P1-01/02/03/07/08 + P2-04/05 全部对抗性反例
  {
    const { assistantPromiseSupportedBySpoken, promiseFulfilledInInterruptedSpoken } = await import(
      '../src/memory-item-store.js'
    );
    const { armFeedback, peekFeedbackArmGen, consumeFeedbackArmByGen } = await import('../src/feedback-arm.js');
    const { profileStore } = await import('../src/profile-store.js');

    // 13a. P1-01 四组反例：
    // (1) 跨句字符拼凑且无 generatedText：「你喜欢听故事吗？我答应你明天讲」-> 拒绝！
    assert.equal(
      assistantPromiseSupportedBySpoken('明天讲故事', '我答应你明天讲', '明天', '你喜欢听故事吗？我答应你明天讲'),
      false,
      'P1-01(1): 前句带「故事」但承诺尾句「我答应你明天讲」缺宾语且未闭合，无 generatedText 时必须拒绝',
    );
    // (2) 同上，且生成全文带 [[DEV:6]] 控制标记 -> 清理控制标记后准确识别未播完，拒绝！
    assert.equal(
      assistantPromiseSupportedBySpoken('明天讲故事', '我答应你明天讲', '明天', '你喜欢听故事吗？我答应你明天讲', {
        interrupted: true,
        generatedText: '[[DEV:6]]你喜欢听故事吗？我答应你明天讲故事。',
      }),
      false,
      'P1-01(2): 生成全文前带 [[DEV:6]] 控制标记时仍必须拦截未播完承诺',
    );
    // (3) 38 字长修饰语纯报幕，尚未进入故事正文 -> 拒绝履约！
    const longPreamble38 = '好的呀亲爱的小朋友，小可现在马上就来给你讲那个超级精彩的冒险海盗故事啦！';
    assert.ok([...longPreamble38].length >= 36);
    assert.equal(
      promiseFulfilledInInterruptedSpoken('周末讲海盗故事', longPreamble38, null),
      false,
      'P1-01(3): >28字长修饰纯报幕句尚未进入故事正文，严禁判定已履约',
    );
    // (4) 实播 49 字（14 字报幕 + 35 字正文）、生成全文 89 字（35 / 89 < 50%）-> 拒绝履约！
    const ann14 = '好的，我这就给你讲海盗故事。'; // 14 chars
    const body35 = '从前在大海深处有一艘红色帆船每天沿着金色海岸线寻找古老神秘月亮岛的宝藏'; // 35 chars
    const extra40 = '后来小船长穿越了暴风海峡和迷雾暗礁终于解开星盘密码把宝藏分给了全岛善良的渔民们。'; // 40 chars
    assert.equal([...(ann14 + body35)].length, 49);
    assert.equal([...(ann14 + body35 + extra40)].length, 89);
    assert.equal(
      promiseFulfilledInInterruptedSpoken('周末讲海盗故事', ann14 + body35, ann14 + body35 + extra40),
      false,
      'P1-01(4): 剥离报幕后正文 35 字占全文 89 字不足 50%，必须拒绝履约',
    );

    // 13b. P1-02 抽取飞行期间历史 user 承诺被撤回：A 轮孩子说「我答应明天去游泳」，B 轮抽取中途撤回 A -> 承诺严禁入库！
    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      const tkSwimA = `sn-${SN}-1797300901:1`;
      const pSwimA = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkSwimA,
        userText: '我答应明天去游泳',
        assistantText: '好呀，明天游泳记得热身哦。',
      });
      const tkSwimB = `sn-${SN}-1797300902:1`;
      const pSwimB = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkSwimB,
        userText: '今天晚餐吃面条',
        assistantText: '面条热乎乎的真香呀。',
      });
      let llmCalls13b = 0;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        llmCalls13b += 1;
        const bodyStr = String(init?.body ?? '');
        if (llmCalls13b === 1) {
          // 第一次抽取飞行期间，A 轮被整轮撤回！
          const retResp = await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300901`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({
                turn_key: tkSwimA,
                user_text: '我答应明天去游泳',
                spoken_text: '',
                retract_turn: true,
              }),
            },
          );
          assert.equal(retResp.status, 200);
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      promises: [
                        { by: 'child', content: '明天去游泳', evidence: '我答应明天去游泳', due_text: '明天' },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        assert.equal(bodyStr.includes('我答应明天去游泳'), false, '重抽窗口不得再包含已撤回的 A 轮');
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({ promises: [] }) } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        ACCOUNT,
        [
          { role: 'user', content: '我答应明天去游泳', id: pSwimA.userMsgId },
          { role: 'assistant', content: '好呀，明天游泳记得热身哦。', id: pSwimA.assistantMsgId },
          { role: 'user', content: '今天晚餐吃面条', id: pSwimB.userMsgId },
          { role: 'assistant', content: '面条热乎乎的真香呀。', id: pSwimB.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      assert.equal(conversationStore.getById(pSwimA.userMsgId!), null, 'A 轮消息应已物理删除');
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content.includes('明天去游泳')),
        false,
        'P1-02: 抽取飞行期间被撤回的 A 轮孩子承诺严禁入库成为 active',
      );

      // 13c. P1-03 空来源(source_msg_id='')与排除来源(memory_excluded=true)在履约回滚时严禁复活为 active
      memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '明天讲无源神秘故事',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '这段原话在库里根本不存在',
          source_msg_id: '',
          session_id: 'rtc',
        },
      ]);
      const pExcludedOrigin = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: `sn-${SN}-1797300903:1`,
        userText: '方舟测试排除轮',
        assistantText: '我答应你明天讲排除轮故事。',
        memoryExcluded: true,
      });
      memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '明天讲排除轮故事',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '我答应你明天讲排除轮故事',
          source_msg_id: pExcludedOrigin.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      const emptySrcP = memoryItemStore.listActivePromises(ACCOUNT).find((p) => p.content === '明天讲无源神秘故事')!;
      const exclSrcP = memoryItemStore.listActivePromises(ACCOUNT).find((p) => p.content === '明天讲排除轮故事')!;
      assert.ok(emptySrcP && exclSrcP);

      const tkResolveBad = `sn-${SN}-1797300904:1`;
      const pResolveBad = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkResolveBad,
        userText: '快讲吧',
        assistantText: '好呀。这里是一段长长的故事正文用来模拟先被标记为已兑现然后再被截断。',
      });
      memoryItemStore.resolvePromisesByIds(ACCOUNT, [emptySrcP.id, exclSrcP.id], 'extractor', {
        userMsgId: pResolveBad.userMsgId,
        assistantMsgId: pResolveBad.assistantMsgId,
      });
      memoryItemStore.retractInvalidatedAssistantQuotes(
        ACCOUNT,
        pResolveBad.assistantMsgId!,
        '好呀。',
        '好呀。这里是一段长长的故事正文用来模拟先被标记为已兑现然后再被截断。',
      );
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === emptySrcP.id || p.id === exclSrcP.id),
        false,
        'P1-03: 空来源且无库内证据或 memory_excluded=true 的旧承诺在履约撤销后必须软撤回，严禁复活为 active',
      );

      // 13d. P1-07 两组反例：
      // 反例 1：普通投机轮发起时无反馈(feedback_gen=0)，播完前用户新点吐槽 arm -> 正常落库，新吐槽开关绝不被消费！
      while (peekFeedbackArmGen(ACCOUNT) !== null) {
        consumeFeedbackArmByGen(ACCOUNT, peekFeedbackArmGen(ACCOUNT)!);
      }
      const specIdNormal = `spec-${SN}-1797300905-1`;
      globalThis.fetch = (async () =>
        new Response('data: {"choices":[{"delta":{"content":"普通投机回答。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })) as typeof fetch;
      const warmNormal = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300905`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': specIdNormal },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '继续' }] }),
        },
      );
      assert.equal(warmNormal.headers.get('x-xiaoke-feedback-gen'), '0');
      await warmNormal.text();

      // 播完前用户新点吐槽开关，并且发起一轮同文「继续」的新吐槽投机预热！
      const newlyArmedGen = armFeedback(ACCOUNT);
      const specIdNewFb = `spec-${SN}-1797300905-2`;
      const warmNewFb = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300905`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': specIdNewFb },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '继续' }] }),
        },
      );
      assert.equal(warmNewFb.headers.get('x-xiaoke-feedback-gen'), String(newlyArmedGen));
      await warmNewFb.text();

      // 旧普通投机轮结算（spec_req_id=specIdNormal, feedback_gen=0）：不得返回 feedback，不得消费 newlyArmedGen！
      const tkNormalSpec = `sn-${SN}-1797300905:1`;
      const persistNormalResp = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300905`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkNormalSpec,
            spec_req_id: specIdNormal,
            feedback_gen: 0,
            user_text: '继续',
            assistant_text: '普通投机回答。',
            history: [],
          }),
        },
      );
      assert.equal(persistNormalResp.status, 200);
      const persistNormalJson = (await persistNormalResp.json()) as { persisted: boolean; reason?: string };
      assert.equal(persistNormalJson.persisted, true, 'P1-07(1): 普通投机轮播完前新 arm 吐槽时仍必须按普通轮落库');
      assert.equal(persistNormalJson.reason, undefined);
      assert.equal(peekFeedbackArmGen(ACCOUNT), newlyArmedGen, 'P1-07(1): 新 arm 的吐槽开关严禁被旧普通投机轮消费');

      // 反例 2：同文「继续」的旧普通轮迟到 spoken-truncate（即使不传 feedback_gen）与新吐槽投机轮同文 -> 不得误删旧轮或消费新开关！
      const lateSameTextResp = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300905`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkNormalSpec,
            user_text: '继续',
            spoken_text: '普通投机',
            generated_text: '普通投机回答。',
          }),
        },
      );
      assert.equal(lateSameTextResp.status, 200);
      const lateSameTextJson = (await lateSameTextResp.json()) as { action: string };
      assert.equal(lateSameTextJson.action, 'truncated', 'P1-07(2): 同文旧普通轮迟到截断必须为 truncated 而非 excluded_feedback');
      assert.equal(peekFeedbackArmGen(ACCOUNT), newlyArmedGen, 'P1-07(2): 同文新吐槽开关必须完好保留');
      consumeFeedbackArmByGen(ACCOUNT, newlyArmedGen);

      // 13e. P1-08 跨库补偿首次 SQLITE_BUSY 失败返回 500，重试 200 后必须仍触发 1 次记忆抽取（且第三次重复请求不再重复抽取）！
      const tkCrossBusy = `sn-${SN}-1797300906:1`;
      conversationStore.reconcileInterruptedAssistant({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkCrossBusy,
        userText: '我特别喜欢搭乐高积木和看宇宙纪录片',
        spokenText: '乐高积木真好玩呀。',
        generatedText: '乐高积木真好玩呀。',
        allowInsertIfMissing: true,
      });
      const origRetractQuotes = memoryItemStore.retractInvalidatedAssistantQuotes.bind(memoryItemStore);
      let failCrossOnce = true;
      (
        memoryItemStore as unknown as {
          retractInvalidatedAssistantQuotes: typeof memoryItemStore.retractInvalidatedAssistantQuotes;
        }
      ).retractInvalidatedAssistantQuotes = (...args) => {
        if (failCrossOnce) {
          failCrossOnce = false;
          throw new Error('SQLITE_BUSY: simulated profile.db lock during cross-db reconcile');
        }
        return origRetractQuotes(...args);
      };
      let extractCalls13e = 0;
      globalThis.fetch = (async () => {
        extractCalls13e += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({}) } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;
      try {
        const crossPayload = JSON.stringify({
          turn_key: tkCrossBusy,
          user_text: '我特别喜欢搭乐高积木和看宇宙纪录片',
          assistant_text: '乐高积木真好玩呀。下次我们还可以一起聊太空飞船的设计！',
          history: [],
        });
        const rCross1 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300906`,
          { method: 'POST', headers: AUTH_HEADERS, body: crossPayload },
        );
        assert.equal(rCross1.status, 500, '首次跨库补偿失败必须返回 500');
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(extractCalls13e, 0, '500 失败当次不得提前跑抽取');

        const rCross2 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300906`,
          { method: 'POST', headers: AUTH_HEADERS, body: crossPayload },
        );
        assert.equal(rCross2.status, 200, '重试跨库补偿应成功返回 200');
        await new Promise((r) => setTimeout(r, 35));
        assert.ok(extractCalls13e >= 1, 'P1-08: 跨库补偿重试成功后必须恢复执行记忆抽取，严禁永久丢失副作用');
        const callsAfterRetry = extractCalls13e;

        const rCross3 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797300906`,
          { method: 'POST', headers: AUTH_HEADERS, body: crossPayload },
        );
        assert.equal(rCross3.status, 200);
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(extractCalls13e, callsAfterRetry, '第三次幂等重试不得重复触发抽取');
      } finally {
        (
          memoryItemStore as unknown as {
            retractInvalidatedAssistantQuotes: typeof memoryItemStore.retractInvalidatedAssistantQuotes;
          }
        ).retractInvalidatedAssistantQuotes = origRetractQuotes;
      }

      // 13f. P2-04 非投机 /chat/completions 建档抽取飞行期间撤回历史 A 轮「我叫天天」-> 严禁把已删昵称写入 profile！
      const SN_ONB = 'BJP00399990000000088';
      const ACCT_ONB = `device-${SN_ONB}`;
      deviceRegistryStore.add(SN_ONB, 'onboarding-retract-test');
      deviceRegistryStore.setAccountId(SN_ONB, ACCT_ONB);
      profileStore.upsertBasics(ACCT_ONB, {});
      const tkOnbA = `sn-${SN_ONB}-1797300907:1`;
      conversationStore.persistTurnByKey({
        accountId: ACCT_ONB,
        sessionId: 'rtc',
        turnKey: tkOnbA,
        userText: '我叫天天',
        assistantText: '你好呀天天！',
      });
      let onbExtractCall = 0;
      let onbReextractClean = false;
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        const bodyStr = String(init?.body ?? '');
        // 区分流式主回复与非流式 onboarding/memory 抽取
        if (bodyStr.includes('"stream":true')) {
          return new Response(
            'data: {"choices":[{"delta":{"content":"今天想玩什么游戏呀？"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (bodyStr.includes('建档信息抽取器')) {
          onbExtractCall += 1;
          if (onbExtractCall === 1 && bodyStr.includes('孩子: 我叫天天')) {
            // 建档抽取飞行期间，撤回 A 轮！
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_ONB}-1797300907`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({
                  turn_key: tkOnbA,
                  user_text: '我叫天天',
                  spoken_text: '',
                  retract_turn: true,
                }),
              },
            );
            return new Response(
              JSON.stringify({ choices: [{ message: { content: JSON.stringify({ nickname: '天天' }) } }] }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          onbReextractClean = !bodyStr.includes('孩子: 我叫天天');
          return new Response(
            JSON.stringify({ choices: [{ message: { content: JSON.stringify({}) } }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        void url;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({}) } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const chatOnbResp = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_ONB}-1797300908`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': `sn-${SN_ONB}-1797300908:1` },
          body: JSON.stringify({
            model: 'xiaoke-ark',
            messages: [
              { role: 'user', content: '我叫天天' },
              { role: 'assistant', content: '你好呀天天！' },
              { role: 'user', content: '我们开始聊天吧' },
            ],
          }),
        },
      );
      assert.equal(chatOnbResp.status, 200);
      await chatOnbResp.text();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(onbExtractCall, 2, 'P2-04: 建档窗口被撤回后应触发一次基于净化窗口的重抽');
      assert.equal(onbReextractClean, true, 'P2-04: 重抽建档窗口严禁再包含已撤回的 A 轮「我叫天天」');
      assert.equal(
        profileStore.getProfile(ACCT_ONB)?.nickname ?? '',
        '',
        'P2-04: 建档抽取飞行期间已撤回的 A 轮「我叫天天」严禁写入 profile.nickname',
      );
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }

    // 13g. P2-05 Store 内部非字符串防御：{n:1} 与 {n:2} 不碰撞，{toString:null} 不抛异常
    const obj1 = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: { n: 1 } as unknown as string,
      userText: '对象键1',
      assistantText: '答1',
    });
    const obj2 = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: { n: 2 } as unknown as string,
      userText: '对象键2',
      assistantText: '答2',
    });
    assert.equal(obj1.persisted, true);
    assert.equal(obj2.persisted, true);
    assert.notEqual(obj1.userMsgId, obj2.userMsgId, 'P2-05: {n:1} 与 {n:2} 严禁碰撞为同一 turn_key');

    const nullProtoObj = Object.assign(Object.create(null), { toString: null, k: 42 });
    const objNoToStr = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: nullProtoObj as unknown as string,
      userText: '无toString对象',
      assistantText: '安全落库',
    });
    assert.equal(objNoToStr.persisted, true, 'P2-05: {toString:null} 严禁抛转换异常');
    assert.equal(conversationStore.hasTurnState(ACCOUNT, { toString: null, k: 42 }), true);
  }

  // 14. [Round-6 Codex 终审扩展反例集] 逐条验证 P1-01/02/03/07/08 + P2-05 全部扩展对抗反例
  {
    const { parseEpisodic } = await import('../src/memory-extractor.js');
    const { promiseFulfilledInInterruptedSpoken } = await import('../src/memory-item-store.js');
    const { armFeedback } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');
    const { profileStore } = await import('../src/profile-store.js');

    // 14a. P1-01 四组扩展反例（经真实 parseEpisodic 入口 + 报幕标题「森林里」）：
    // (1) 前置疑问分句含宾语：「明天想听故事吗，我答应你明天讲笑话。」-> 候选「明天讲故事」必须拒绝！
    const epBorrowPrev = parseEpisodic(
      JSON.stringify({
        promises: [{ by: 'xiaoke', content: '明天讲故事', due_text: '明天', evidence: '我答应你明天讲笑话' }],
      }),
      [{ role: 'assistant', content: '明天想听故事吗，我答应你明天讲笑话。' }],
      { sessionId: 'rtc', activePromises: [] },
    );
    assert.equal(epBorrowPrev, null, 'P1-01(R6-1): 严禁跨前置疑问分句借用「故事」');

    // (2) 后置推迟分句含宾语：「我答应你明天讲笑话，故事以后再说。」-> 候选「明天讲故事」必须拒绝！
    const epBorrowNext = parseEpisodic(
      JSON.stringify({
        promises: [{ by: 'xiaoke', content: '明天讲故事', due_text: '明天', evidence: '我答应你明天讲笑话' }],
      }),
      [{ role: 'assistant', content: '我答应你明天讲笑话，故事以后再说。' }],
      { sessionId: 'rtc', activePromises: [] },
    );
    assert.equal(epBorrowNext, null, 'P1-01(R6-2): 严禁跨后置分句「故事以后再说」借用「故事」');

    // (3) 完整引文含末尾句号 vs 不含句号：「我答应你明天讲故事。」-> 两者都必须接受（零误拒回归）！
    for (const ev of ['我答应你明天讲故事。', '我答应你明天讲故事']) {
      const epFullQuote = parseEpisodic(
        JSON.stringify({
          promises: [{ by: 'xiaoke', content: '明天讲故事', due_text: '明天', evidence: ev }],
        }),
        [{ role: 'assistant', content: '我答应你明天讲故事。' }],
        { sessionId: 'rtc', activePromises: [] },
      );
      assert.equal(epFullQuote?.items.length, 1, `P1-01(R6-3): 完整真实承诺引文(${ev})必须正常接受`);
    }

    // (4) 故事标题含「森林里」的纯长报幕句 -> 严禁当作正文误判履约！
    assert.equal(
      promiseFulfilledInInterruptedSpoken(
        '周末讲海盗故事',
        '好的呀亲爱的小朋友，小可现在马上就来给你讲那个超级精彩的森林里冒险海盗故事啦！',
        null,
      ),
      false,
      'P1-01(R6-4): 标题含「森林里」的纯长报幕句严禁判定已履约',
    );

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 14b. P1-02 重抽前刷新 activePromises + 无引文事件禁止无文本支撑回退绑定 lastUser：
      const tkSwim2A = `sn-${SN}-1797301001:1`;
      const pSwim2A = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkSwim2A,
        userText: '我答应明天去滑冰',
        assistantText: '好呀，明天滑冰注意安全哦。',
      });
      memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '明天去滑冰',
          subject: 'child',
          due_text: '明天',
          source_role: 'user',
          source_quote: '我答应明天去滑冰',
          source_msg_id: pSwim2A.userMsgId,
          session_id: 'rtc',
        },
      ]);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天去滑冰'),
        true,
      );
      const tkSwim2B = `sn-${SN}-1797301002:1`;
      const pSwim2B = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkSwim2B,
        userText: '今天晚餐吃饺子',
        assistantText: '饺子热腾腾的好好吃呀。',
      });
      let calls14b = 0;
      let reextractPromptHadRetractedPromise = true;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        calls14b += 1;
        const bodyStr = String(init?.body ?? '');
        if (calls14b === 1) {
          const retA = await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797301001`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({
                turn_key: tkSwim2A,
                user_text: '我答应明天去滑冰',
                spoken_text: '',
                retract_turn: true,
              }),
            },
          );
          assert.equal(retA.status, 200);
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ events: ['明天去滑冰'] }) } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        reextractPromptHadRetractedPromise = bodyStr.includes('明天去滑冰');
        // 即使模拟模型仍幻觉返回无引文事件 events: ["明天去滑冰"]，也必须因与 B 轮「今天晚餐吃饺子」无文本支撑而拒写！
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ events: ['明天去滑冰'] }) } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        ACCOUNT,
        [
          { role: 'user', content: '我答应明天去滑冰', id: pSwim2A.userMsgId },
          { role: 'assistant', content: '好呀，明天滑冰注意安全哦。', id: pSwim2A.assistantMsgId },
          { role: 'user', content: '今天晚餐吃饺子', id: pSwim2B.userMsgId },
          { role: 'assistant', content: '饺子热腾腾的好好吃呀。', id: pSwim2B.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      assert.equal(reextractPromptHadRetractedPromise, false, 'P1-02(R6): 重抽 known 上下文不得继续携带已随 A 轮撤回的旧承诺');
      assert.equal(
        memoryItemStore
          .listByAccount(ACCOUNT)
          .items.some((it) => it.status === 'active' && it.content.includes('明天去滑冰')),
        false,
        'P1-02(R6): 无引文事件在缺少文本支撑时严禁冒用 B 轮 ID 入库成为 active',
      );

      // 14c. P1-03 历史空 ID 承诺(source_msg_id='')重开时必须原子回填已验证的来源消息 ID，随后撤回 A 轮必须能联动撤回该承诺！
      const tkZebraA = `sn-${SN}-1797301003:1`;
      const pZebraA = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkZebraA,
        userText: '明天讲斑马吗',
        assistantText: '好呀，我答应你明天讲斑马故事。',
      });
      memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '明天讲斑马故事',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '我答应你明天讲斑马故事',
          source_msg_id: '', // 模拟历史遗留空 ID
          session_id: 'rtc',
        },
      ]);
      const zebra = memoryItemStore.listActivePromises(ACCOUNT).find((p) => p.content === '明天讲斑马故事')!;
      assert.ok(zebra);
      const tkZebraB = `sn-${SN}-1797301004:1`;
      const pZebraB = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkZebraB,
        userText: '讲斑马故事',
        assistantText: '草原上有一只勇敢的小斑马每天奔跑穿过河流寻找绿洲，最后带大家找到了甘甜泉水。',
      });
      memoryItemStore.resolvePromisesByIds(ACCOUNT, [zebra.id], 'extractor', {
        userMsgId: pZebraB.userMsgId,
        assistantMsgId: pZebraB.assistantMsgId,
      });
      // 先撤回履约轮 B -> zebra 重开并回填 pZebraA.assistantMsgId
      const retZebraB = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797301004`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkZebraB,
            user_text: '讲斑马故事',
            spoken_text: '',
            retract_turn: true,
          }),
        },
      );
      assert.equal(retZebraB.status, 200);
      assert.equal(memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === zebra.id), true);

      // 再撤回原始承诺轮 A -> 必须成功追踪并撤回 zebra（retractedMemory >= 1）！
      const retZebraA = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797301003`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkZebraA,
            user_text: '明天讲斑马吗',
            spoken_text: '',
            retract_turn: true,
          }),
        },
      );
      assert.equal(retZebraA.status, 200);
      const retZebraAJson = (await retZebraA.json()) as { retractedMemory: number };
      assert.ok(retZebraAJson.retractedMemory >= 1, 'P1-03(R6): 重开回填 source_msg_id 后撤回 A 轮必须命中撤回');
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.id === zebra.id),
        false,
        'P1-03(R6): 原始来源 A 删除后斑马承诺不得仍残留为 active',
      );

      // 14d. P1-07 单次 armFeedback 被两个不同投机预热请求同时探测到同一代次时，仅首个结算轮按吐槽排除，第二个必须降级按普通对话落库！
      const genSingle = armFeedback(ACCOUNT);
      assert.ok(genSingle >= 100_000_000_000_000, 'P1-07(R6): arm 代次必须采用跨重启单调时间戳基数');
      const fbCountBefore = feedbackStore.list(ACCOUNT).length;
      globalThis.fetch = (async () =>
        new Response('data: {"choices":[{"delta":{"content":"测试回复。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })) as typeof fetch;

      const specDup1 = `spec-${SN}-1797301005-1`;
      const specDup2 = `spec-${SN}-1797301005-2`;
      for (const [sid, ut] of [
        [specDup1, '我要吐槽啦'],
        [specDup2, '今天天气如何呀'],
      ] as const) {
        const w = await app.request(
          `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797301005`,
          {
            method: 'POST',
            headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': sid },
            body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: ut }] }),
          },
        );
        assert.equal(w.headers.get('x-xiaoke-feedback-gen'), String(genSingle));
        await w.text();
      }

      const tkDup1 = `sn-${SN}-1797301005:1`;
      const tkDup2 = `sn-${SN}-1797301005:2`;
      const settleDup1 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797301005`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkDup1,
            spec_req_id: specDup1,
            feedback_gen: genSingle,
            user_text: '我要吐槽啦',
            assistant_text: '收到你的吐槽！',
            history: [],
          }),
        },
      );
      const jDup1 = (await settleDup1.json()) as { persisted: boolean; reason?: string };
      assert.equal(jDup1.persisted, false);
      assert.equal(jDup1.reason, 'feedback');

      const settleDup2 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797301005`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkDup2,
            spec_req_id: specDup2,
            feedback_gen: genSingle,
            user_text: '今天天气如何呀',
            assistant_text: '今天晴空万里！',
            history: [],
          }),
        },
      );
      const jDup2 = (await settleDup2.json()) as { persisted: boolean; reason?: string };
      assert.equal(jDup2.persisted, true, 'P1-07(R6): 第二个竞争同一代次的不同轮次必须按普通轮正常落库');
      assert.equal(jDup2.reason, undefined);
      assert.equal(
        feedbackStore.list(ACCOUNT).length - fbCountBefore,
        1,
        'P1-07(R6): 一次 armFeedback 无论并发几个预热请求，最多只能写入 1 条反馈',
      );

      // 14e. P1-08 跨库补偿成功后首次 profileStore.getProfile 抛 SQLITE_BUSY -> 返回 500，重试后建档与记忆抽取必须各精确执行 1 次！
      const SN_P108 = 'BJP00399990000000089';
      const ACCT_P108 = `device-${SN_P108}`;
      deviceRegistryStore.add(SN_P108, 'p108-profile-busy-test');
      deviceRegistryStore.setAccountId(SN_P108, ACCT_P108);
      profileStore.upsertBasics(ACCT_P108, {}); // needsOnboarding = true

      const tkP108 = `sn-${SN_P108}-1797301006:1`;
      conversationStore.reconcileInterruptedAssistant({
        accountId: ACCT_P108,
        sessionId: 'rtc',
        turnKey: tkP108,
        userText: '我叫小星，喜欢看银河系',
        spokenText: '你好呀小星！',
        generatedText: '你好呀小星！',
        allowInsertIfMissing: true,
      });

      const origGetProfile = profileStore.getProfile.bind(profileStore);
      let failProfileReadOnce = true;
      (profileStore as unknown as { getProfile: typeof profileStore.getProfile }).getProfile = (...args) => {
        if (failProfileReadOnce && args[0] === ACCT_P108) {
          failProfileReadOnce = false;
          throw new Error('SQLITE_BUSY: simulated profileStore.getProfile read failure');
        }
        return origGetProfile(...args);
      };
      let onbCalls14e = 0;
      let memCalls14e = 0;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const bodyStr = String(init?.body ?? '');
        if (bodyStr.includes('建档信息抽取器')) onbCalls14e += 1;
        else memCalls14e += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({}) } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;
      try {
        const p108Payload = JSON.stringify({
          turn_key: tkP108,
          user_text: '我叫小星，喜欢看银河系',
          assistant_text: '你好呀小星！我们以后一起探索银河系的奥秘吧。',
          history: [],
        });
        const r1 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_P108}-1797301006`,
          { method: 'POST', headers: AUTH_HEADERS, body: p108Payload },
        );
        assert.equal(r1.status, 500, 'P1-08(R6): profileStore.getProfile 抛错必须返回 500 且不提前消耗执行权');
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(onbCalls14e, 0);
        assert.equal(memCalls14e, 0);

        const r2 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_P108}-1797301006`,
          { method: 'POST', headers: AUTH_HEADERS, body: p108Payload },
        );
        assert.equal(r2.status, 200);
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(onbCalls14e, 1, 'P1-08(R6): 重试成功后建档抽取必须精确执行 1 次');
        assert.equal(memCalls14e, 1, 'P1-08(R6): 重试成功后记忆抽取必须精确执行 1 次');

        const r3 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_P108}-1797301006`,
          { method: 'POST', headers: AUTH_HEADERS, body: p108Payload },
        );
        assert.equal(r3.status, 200);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(onbCalls14e, 1, 'P1-08(R6): 再次重复请求不得二次触发建档抽取');
        assert.equal(memCalls14e, 1, 'P1-08(R6): 再次重复请求不得二次触发记忆抽取');
      } finally {
        (profileStore as unknown as { getProfile: typeof profileStore.getProfile }).getProfile = origGetProfile;
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }

    // 14f. P2-05 附加属性数组 Object.assign([], {n:1}) 显式拒绝防碰撞 + Symbol() 领取执行权返回 false
    assert.throws(
      () =>
        conversationStore.persistTurnByKey({
          accountId: ACCOUNT,
          sessionId: 'rtc',
          turnKey: Object.assign([], { n: 1 }) as unknown as string,
          userText: '附加属性数组',
          assistantText: '拒绝',
        }),
      TypeError,
      'P2-05(R6): 带附加非索引属性的数组必须显式拒绝防碰撞',
    );
    assert.equal(
      conversationStore.claimTurnSideEffects(ACCOUNT, Symbol('bad')),
      false,
      'P2-05(R6): 非法 Symbol 键领取副作用执行权必须返回 false',
    );
  }

  // 15. [Round-7 Codex 终审扩展对抗与跨进程持久化回归]
  {
    const { execFileSync } = await import('node:child_process');
    const { assistantPromiseSupportedBySpoken, userPromiseSupportedByText } = await import('../src/memory-item-store.js');
    const { armFeedback } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');
    const { profileStore } = await import('../src/profile-store.js');

    // 15a. P1-01(R7): 否定承诺、跨普通陈述分句借宾语、时间错位分句均必须被严格拒绝；合法纯引导头分句保持放行
    for (const badSpoken of [
      '故事就算了，我答应你明天讲笑话。',
      '故事已经结束了，我答应你明天讲笑话。',
      '我答应你今天讲故事，明天讲笑话。',
      '我答应你明天不讲故事。',
      '我明天没空给你讲故事。',
      '我明天讲笑话不讲故事。',
    ]) {
      assert.equal(
        assistantPromiseSupportedBySpoken('明天讲故事', '我答应你', '明天', badSpoken),
        false,
        `P1-01(R7): 伪承诺/否定承诺「${badSpoken}」必须被拒绝`,
      );
    }
    assert.equal(
      assistantPromiseSupportedBySpoken('明天讲恐龙故事', '我答应你，明天给你讲恐龙故事', '明天', '我答应你，明天给你讲恐龙故事。'),
      true,
      'P1-01(R7): 白名单纯承诺头 + 紧邻动作分句应正常放行',
    );
    assert.equal(
      assistantPromiseSupportedBySpoken('明天讲白鲸的故事', '明天小可给你讲白鲸的故事', '明天', '哇，明天小可给你讲白鲸的故事好不好？'),
      true,
      'P1-01(R7): 单分句尾缀「好不好？」不得误判为否定动作',
    );

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 15b. P1-02(R7): Turn A「我答应明天去滑冰」飞行期被撤回，Turn B 为「明天去上学」时，
      // 无论重抽 LLM 残留输出 events:["明天去滑冰"] / ["去滑冰"]、concerns:[{content:"明天考试"}] 还是 child promise(quote:"明天去")，均严禁凭「明天去」虚高重合度错绑落库！
      const SN_R7_02 = 'BJP00399990000000091';
      const ACCT_R7_02 = `device-${SN_R7_02}`;
      deviceRegistryStore.add(SN_R7_02, 'r7-p102-core-overlap');
      deviceRegistryStore.setAccountId(SN_R7_02, ACCT_R7_02);
      profileStore.upsertBasics(ACCT_R7_02, { nickname: '小冰', gender: '男孩' });

      const tkSkateA = `sn-${SN_R7_02}-1797302001:1`;
      const pSkateA = conversationStore.persistTurnByKey({
        accountId: ACCT_R7_02,
        sessionId: 'rtc',
        turnKey: tkSkateA,
        userText: '我答应明天去滑冰',
        assistantText: '滑冰真酷呀！',
      });
      const tkSchoolB = `sn-${SN_R7_02}-1797302002:1`;
      const pSchoolB = conversationStore.persistTurnByKey({
        accountId: ACCT_R7_02,
        sessionId: 'rtc',
        turnKey: tkSchoolB,
        userText: '明天去上学',
        assistantText: '上学加油哦！',
      });

      let retractTriggered15b = false;
      globalThis.fetch = (async () => {
        if (!retractTriggered15b) {
          retractTriggered15b = true;
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R7_02}-1797302001`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({
                turn_key: tkSkateA,
                user_text: '我答应明天去滑冰',
                spoken_text: '',
                retract_turn: true,
              }),
            },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    events: ['明天去滑冰', '去滑冰'],
                    concerns: [{ content: '明天考试', due_text: '明天' }],
                    promises: [{ by: 'child', content: '明天去滑冰', due_text: '明天', evidence: '明天去' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        ACCT_R7_02,
        [
          { role: 'user', content: '我答应明天去滑冰', id: pSkateA.userMsgId },
          { role: 'assistant', content: '滑冰真酷呀！', id: pSkateA.assistantMsgId },
          { role: 'user', content: '明天去上学', id: pSchoolB.userMsgId },
          { role: 'assistant', content: '上学加油哦！', id: pSchoolB.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );

      const items15b = memoryItemStore.listByAccount(ACCT_R7_02).items.filter((i) => i.status === 'active');
      assert.equal(
        items15b.some((i) => i.content.includes('滑冰') || i.content.includes('考试')),
        false,
        'P1-02(R7): 已撤回轮的核心事实词「滑冰/考试」绝不得凭时间停用词「明天去」错绑到「明天去上学」入库',
      );

      // 15c. P1-03(R7): 历史无 source_msg_id 的承诺（含 child 与 assistant）在存在更新的前缀相似轮 Turn C 时，
      // 重开必须按完整语义+时间上界精确回填真实来源 Turn A（绝不错绑 Turn C，也绝不因 Turn C 在前而误撤回 Turn A）！
      const SN_R7_03 = 'BJP00399990000000092';
      const ACCT_R7_03 = `device-${SN_R7_03}`;
      deviceRegistryStore.add(SN_R7_03, 'r7-p103-origin-disambig');
      deviceRegistryStore.setAccountId(SN_R7_03, ACCT_R7_03);

      // 子场景 1: child promise (Turn A: 我答应明天去滑冰, Turn C: 我答应明天去上学, quote="我答应明天去", source_msg_id="")
      assert.equal(userPromiseSupportedByText('明天去滑冰', '我答应明天去', '明天', '我答应明天去上学'), false);
      assert.equal(userPromiseSupportedByText('明天去滑冰', '我答应明天去', '明天', '我答应明天去滑冰'), true);
      const tkChildA = `sn-${SN_R7_03}-1797302010:1`;
      const pChildA = conversationStore.persistTurnByKey({
        accountId: ACCT_R7_03,
        sessionId: 'rtc',
        turnKey: tkChildA,
        userText: '我答应明天去滑冰',
        assistantText: '好呀，拉钩！',
      });
      memoryItemStore.addItems(ACCT_R7_03, [
        {
          type: 'promise',
          content: '明天去滑冰',
          subject: 'child',
          due_text: '明天',
          source_role: 'user',
          source_quote: '我答应明天去',
          source_msg_id: '',
          session_id: 'rtc',
        },
      ]);
      const childSkate = memoryItemStore.listActivePromises(ACCT_R7_03).find((p) => p.content === '明天去滑冰')!;
      assert.ok(childSkate);
      const tkChildC = `sn-${SN_R7_03}-1797302011:1`;
      conversationStore.persistTurnByKey({
        accountId: ACCT_R7_03,
        sessionId: 'rtc',
        turnKey: tkChildC,
        userText: '我答应明天去上学',
        assistantText: '真乖！',
      });
      const tkChildB = `sn-${SN_R7_03}-1797302012:1`;
      const pChildB = conversationStore.persistTurnByKey({
        accountId: ACCT_R7_03,
        sessionId: 'rtc',
        turnKey: tkChildB,
        userText: '我已经去滑冰回来啦',
        assistantText: '太棒了！',
      });
      memoryItemStore.resolvePromisesByIds(ACCT_R7_03, [childSkate.id], 'extractor', {
        userMsgId: pChildB.userMsgId,
        assistantMsgId: pChildB.assistantMsgId,
      });

      // 撤回履约轮 B -> 必须精确定位并回填 Turn A (pChildA.userMsgId)，绝不错绑 Turn C！
      const retChildB = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R7_03}-1797302012`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({ turn_key: tkChildB, user_text: '我已经去滑冰回来啦', spoken_text: '', retract_turn: true }),
        },
      );
      assert.equal(retChildB.status, 200);
      const reopenedSkate = memoryItemStore.listActivePromises(ACCT_R7_03).find((p) => p.id === childSkate.id)!;
      assert.ok(reopenedSkate, '撤回 B 后承诺应恢复 active');
      assert.equal(reopenedSkate.source_msg_id, pChildA.userMsgId, 'P1-03(R7): 必须精确回填 Turn A 而非前缀相似的 Turn C');

      // 再撤回原始承诺轮 A -> 必须成功撤回该承诺！
      const retChildA = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R7_03}-1797302010`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({ turn_key: tkChildA, user_text: '我答应明天去滑冰', spoken_text: '', retract_turn: true }),
        },
      );
      assert.equal(retChildA.status, 200);
      assert.equal(
        memoryItemStore.listActivePromises(ACCT_R7_03).some((p) => p.id === childSkate.id),
        false,
        'P1-03(R7): 撤回真实来源 Turn A 后孩子滑冰承诺必须被软撤回',
      );

      // 子场景 2: assistant promise (旧轮 Turn A 完整支撑，新轮 Turn C 仅共享前缀「我答应你明天」但讲笑话 -> 重开时不得因先扫到 Turn C 而误判无来源！)
      const tkAsstOrig = `sn-${SN_R7_03}-1797302013:1`;
      const pAsstOrig = conversationStore.persistTurnByKey({
        accountId: ACCT_R7_03,
        sessionId: 'rtc',
        turnKey: tkAsstOrig,
        userText: '明天讲企鹅吗',
        assistantText: '我答应你明天给你讲企鹅故事。',
      });
      memoryItemStore.addItems(ACCT_R7_03, [
        {
          type: 'promise',
          content: '明天讲企鹅故事',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '我答应你明天',
          source_msg_id: '',
          session_id: 'rtc',
        },
      ]);
      const penguin = memoryItemStore.listActivePromises(ACCT_R7_03).find((p) => p.content === '明天讲企鹅故事')!;
      assert.ok(penguin);
      conversationStore.persistTurnByKey({
        accountId: ACCT_R7_03,
        sessionId: 'rtc',
        turnKey: `sn-${SN_R7_03}-1797302014:1`,
        userText: '还讲别的吗',
        assistantText: '我答应你明天讲笑话。',
      });
      const tkPenguinFulfill = `sn-${SN_R7_03}-1797302015:1`;
      const pPenguinFulfill = conversationStore.persistTurnByKey({
        accountId: ACCT_R7_03,
        sessionId: 'rtc',
        turnKey: tkPenguinFulfill,
        userText: '现在讲企鹅故事',
        assistantText: '南极冰原上住着一只爱跳踢踏舞的小企鹅，每天迎着极光练习旋转跳跃。',
      });
      memoryItemStore.resolvePromisesByIds(ACCT_R7_03, [penguin.id], 'extractor', {
        userMsgId: pPenguinFulfill.userMsgId,
        assistantMsgId: pPenguinFulfill.assistantMsgId,
      });
      await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R7_03}-1797302015`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({ turn_key: tkPenguinFulfill, user_text: '现在讲企鹅故事', spoken_text: '', retract_turn: true }),
        },
      );
      const reopenedPenguin = memoryItemStore.listActivePromises(ACCT_R7_03).find((p) => p.id === penguin.id)!;
      assert.ok(reopenedPenguin, 'P1-03(R7): 存在更新前缀轮时不得误撤回旧轮有效小可承诺');
      assert.equal(reopenedPenguin.source_msg_id, pAsstOrig.assistantMsgId);

      // 15d. P1-07(R7): 真实跨进程（子进程 armFeedback + 投机预热 + 冻结 Date.now 退出 -> 父进程结算）+ feedbackStore.add SQLITE_BUSY 500 重试补偿
      const SN_R7_07 = 'BJP00399990000000093';
      const ACCT_R7_07 = `device-${SN_R7_07}`;
      deviceRegistryStore.add(SN_R7_07, 'r7-p107-cross-proc');
      deviceRegistryStore.setAccountId(SN_R7_07, ACCT_R7_07);

      const childSpecId = `spec-${SN_R7_07}-child-1`;
      const frozenNow = Date.now();
      const childCode = `
        const origNow = Date.now;
        Date.now = () => ${frozenNow};
        const { Hono } = await import('hono');
        const { armFeedback } = await import('./src/feedback-arm.js');
        const { customLlmRoute } = await import('./src/routes/custom-llm.js');
        globalThis.fetch = async () => new Response('data: {"choices":[{"delta":{"content":"收到吐槽"},"finish_reason":null}]}\\n\\ndata: [DONE]\\n\\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
        const gen1 = armFeedback(${JSON.stringify(ACCT_R7_07)});
        const gen2 = armFeedback(${JSON.stringify(ACCT_R7_07)});
        const app = new Hono();
        app.route('/v1', customLlmRoute);
        const res = await app.request(${JSON.stringify(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R7_07}-1797302020`)}, {
          method: 'POST',
          headers: {
            authorization: 'Bearer custom-llm-test-key',
            'content-type': 'application/json',
            'x-xiaoke-speculative': '1',
            'x-xiaoke-spec-id': ${JSON.stringify(childSpecId)},
          },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '跨进程吐槽麦克风声音太小' }] }),
        });
        await res.text();
        Date.now = origNow;
        process.stdout.write(JSON.stringify({ gen1, gen2, headerGen: res.headers.get('x-xiaoke-feedback-gen') }));
      `;
      const childOutRaw = execFileSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', childCode], {
        cwd: process.cwd(),
        env: { ...process.env },
        encoding: 'utf8',
      });
      const childOut = JSON.parse(childOutRaw.trim().split('\n').pop()!) as {
        gen1: number;
        gen2: number;
        headerGen: string;
      };
      assert.ok(childOut.gen2 > childOut.gen1, 'P1-07(R7): 即使冻结 Date.now() 连续两次 armFeedback 也必须严格单调递增');
      assert.equal(childOut.headerGen, String(childOut.gen2));

      // 父进程在子进程已完全退出后结算（且故意不传 feedback_gen，同时注入一次 feedbackStore.add SQLITE_BUSY）！
      const origFbAdd = feedbackStore.add.bind(feedbackStore);
      let failFbAddOnce = true;
      (feedbackStore as unknown as { add: typeof feedbackStore.add }).add = (...args) => {
        if (failFbAddOnce) {
          failFbAddOnce = false;
          throw new Error('SQLITE_BUSY: simulated feedbackStore.add lock');
        }
        return origFbAdd(...args);
      };
      try {
        const tkCrossFb = `sn-${SN_R7_07}-1797302020:1`;
        const crossPayload = JSON.stringify({
          turn_key: tkCrossFb,
          spec_req_id: childSpecId, // 不传 feedback_gen，验证跨进程 SQLite spec_req_id 绑定！
          user_text: '跨进程吐槽麦克风声音太小',
          assistant_text: '收到你的吐槽！',
          history: [],
        });
        const fbTry1 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R7_07}-1797302020`,
          { method: 'POST', headers: AUTH_HEADERS, body: crossPayload },
        );
        assert.equal(fbTry1.status, 500, 'P1-07(R7): feedbackStore.add 抛 SQLITE_BUSY 必须返回 500 且不得提前置 feedback_recorded=1');
        assert.equal(feedbackStore.list(ACCT_R7_07).length, 0);

        const fbTry2 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R7_07}-1797302020`,
          { method: 'POST', headers: AUTH_HEADERS, body: crossPayload },
        );
        assert.equal(fbTry2.status, 200);
        const fbTry2Json = (await fbTry2.json()) as { persisted: boolean; memory_excluded: boolean; reason: string };
        assert.equal(fbTry2Json.persisted, false);
        assert.equal(fbTry2Json.memory_excluded, true);
        assert.equal(fbTry2Json.reason, 'feedback');
        assert.equal(
          feedbackStore.list(ACCT_R7_07).filter((f) => f.text.includes('跨进程吐槽麦克风声音太小')).length,
          1,
          'P1-07(R7): 跨进程结算重试成功后必须精确落盘 1 条吐槽反馈',
        );
        assert.equal(
          conversationStore.list({ accountId: ACCT_R7_07, limit: 20 }).length,
          0,
          'P1-07(R7): 跨进程吐槽轮严禁落入 conversation.db',
        );
      } finally {
        (feedbackStore as unknown as { add: typeof feedbackStore.add }).add = origFbAdd;
      }

      // 15e. P1-08(R7):
      // (1) /internal/speculative-persist 下无论第 1 次还是第 2 次 getProfile/listActivePromises 抛错均在 claim 前拦截，绝无 claim 后二次 getProfile 丢记忆；
      // (2) 非投机 SSE /chat/completions 流结束后若 buildVerifiedMemoryWindow 遇瞬态 SQLITE_BUSY，后台有界重试自动恢复建档+记忆双抽取！
      const SN_R7_08 = 'BJP00399990000000094';
      const ACCT_R7_08 = `device-${SN_R7_08}`;
      deviceRegistryStore.add(SN_R7_08, 'r7-p108-sse-retry');
      deviceRegistryStore.setAccountId(SN_R7_08, ACCT_R7_08);
      profileStore.upsertBasics(ACCT_R7_08, {}); // needsOnboarding = true

      let onbCalls15e = 0;
      let memCalls15e = 0;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const bodyStr = String(init?.body ?? '');
        if (bodyStr.includes('"stream":true')) {
          return new Response(
            'data: {"choices":[{"delta":{"content":"你好小宇，宇宙超酷的！"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (bodyStr.includes('建档信息抽取器')) onbCalls15e += 1;
        else memCalls15e += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({}) } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const origBuildWin = conversationStore.buildVerifiedMemoryWindow.bind(conversationStore);
      let failWinOnce = true;
      (conversationStore as unknown as { buildVerifiedMemoryWindow: typeof conversationStore.buildVerifiedMemoryWindow }).buildVerifiedMemoryWindow =
        (...args) => {
          if (failWinOnce && args[0] === ACCT_R7_08) {
            failWinOnce = false;
            throw new Error('SQLITE_BUSY: simulated SSE post-stream window lock');
          }
          return origBuildWin(...args);
        };
      try {
        const sseRes = await app.request(
          `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R7_08}-1797302030`,
          {
            method: 'POST',
            headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': `sn-${SN_R7_08}-1797302030:1` },
            body: JSON.stringify({
              model: 'xiaoke-ark',
              messages: [{ role: 'user', content: '我叫小宇，最喜欢探索宇宙星系' }],
            }),
          },
        );
        assert.equal(sseRes.status, 200);
        await sseRes.text();
        await new Promise((r) => setTimeout(r, 140));
        assert.equal(onbCalls15e, 1, 'P1-08(R7): SSE 流式回复遇瞬态 SQLITE_BUSY 后后台有界重试必须恢复建档抽取 1 次');
        assert.equal(memCalls15e, 1, 'P1-08(R7): SSE 流式回复遇瞬态 SQLITE_BUSY 后后台有界重试必须恢复记忆抽取 1 次');
      } finally {
        (conversationStore as unknown as { buildVerifiedMemoryWindow: typeof conversationStore.buildVerifiedMemoryWindow }).buildVerifiedMemoryWindow =
          origBuildWin;
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }

    // 15f. P2-05(R7): 不可枚举附加属性数组 Object.defineProperty([], 'n', { value: 1 }) 与不可枚举对象属性必须显式拒绝，绝不与 [] / {} 哈希碰撞！
    const stealthArr = Object.defineProperty([], 'n', { value: 1, enumerable: false });
    const stealthObj = Object.defineProperty({}, 'secret', { value: 1, enumerable: false });
    assert.throws(
      () =>
        conversationStore.persistTurnByKey({
          accountId: ACCOUNT,
          sessionId: 'rtc',
          turnKey: stealthArr as unknown as string,
          userText: '不可枚举数组属性',
          assistantText: '必须拒绝',
        }),
      TypeError,
      'P2-05(R7): Object.defineProperty([], "n", { value: 1 }) 必须显式抛出 TypeError 拒绝',
    );
    assert.equal(
      conversationStore.claimTurnSideEffects(ACCOUNT, stealthArr),
      false,
      'P2-05(R7): 不可枚举附加属性数组领取执行权必须返回 false，绝不与 [] 碰撞',
    );
    assert.throws(
      () =>
        conversationStore.persistTurnByKey({
          accountId: ACCOUNT,
          sessionId: 'rtc',
          turnKey: stealthObj as unknown as string,
          userText: '不可枚举对象属性',
          assistantText: '必须拒绝',
        }),
      TypeError,
      'P2-05(R7): 带不可枚举自有属性的对象必须显式拒绝防碰撞',
    );
  }

  // 16. [Round-8 Codex 终审 5 项 P1 实测复现与根治回归]
  {
    const { DatabaseSync } = await import('node:sqlite');
    const { assistantPromiseSupportedBySpoken, userPromiseSupportedByText } = await import('../src/memory-item-store.js');
    const { parseEpisodic } = await import('../src/memory-extractor.js');
    const { extractLlmStore } = await import('../src/extract-llm-store.js');
    const { armFeedback } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');
    const { profileStore } = await import('../src/profile-store.js');

    // 16a. P1-01(R8): 复杂否定结构（「不继续讲」「讲不了」「不想讲」）必须全部拦截，同时「明天放学后，我给你讲故事。」必须正常放行！
    for (const negSpoken of [
      '我答应你明天不继续讲故事了。',
      '我答应你明天讲不了故事。',
      '我答应你明天不想讲故事。',
      '我答应你明天不一定能讲故事。',
      '我答应你明天未必能讲故事。',
    ]) {
      assert.equal(
        assistantPromiseSupportedBySpoken('明天讲故事', '我答应你明天', '明天', negSpoken),
        false,
        `P1-01(R8): 否定变形句「${negSpoken}」必须被严格拒绝`,
      );
    }
    assert.equal(
      assistantPromiseSupportedBySpoken('明天讲故事', '明天放学后，我给你讲故事', '明天', '明天放学后，我给你讲故事。'),
      true,
      'P1-01(R8): 复合纯时间头「明天放学后，我给你讲故事。」不得因「放学」含「学」被误拒',
    );
    assert.equal(
      assistantPromiseSupportedBySpoken('明天讲故事', '我给你讲故事', '明天', '没问题，明天放学后，我给你讲故事。'),
      true,
      'P1-01(R8): 连续纯引导头「没问题，明天放学后，我给你讲故事。」必须正常放行',
    );

    // 真实 /internal/spoken-truncate 链路验证：实播「我答应你明天不继续讲故事了。」必须撤回已落库承诺
    const tkNegTrunc = `sn-${SN}-1797303001:1`;
    const pNegTrunc = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkNegTrunc,
      userText: '明天还能继续讲故事吗',
      assistantText: '我答应你明天不继续讲鲸鱼故事了。我们改玩积木吧。',
    });
    memoryItemStore.addItems(ACCOUNT, [
      {
        type: 'promise',
        content: '明天讲鲸鱼故事',
        subject: 'xiaoke',
        due_text: '明天',
        source_role: 'assistant',
        source_quote: '我答应你明天',
        source_msg_id: pNegTrunc.assistantMsgId,
        session_id: 'rtc',
      },
    ]);
    const rNegTrunc = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797303001`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tkNegTrunc,
          user_text: '明天还能继续讲故事吗',
          spoken_text: '我答应你明天不继续讲鲸鱼故事了。',
          generated_text: '我答应你明天不继续讲鲸鱼故事了。我们改玩积木吧。',
        }),
      },
    );
    assert.equal(rNegTrunc.status, 200);
    const jNegTrunc = (await rNegTrunc.json()) as { retractedMemory: number };
    assert.equal(jNegTrunc.retractedMemory, 1);
    assert.equal(
      memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天讲鲸鱼故事'),
      false,
      'P1-01(R8): /internal/spoken-truncate 截断为「不继续讲」否定文本后必须撤回 active promise',
    );

    // 16b. P1-02(R8):
    // (1) Turn A「我答应明天滑冰」飞行期撤回 + Turn B「我答应明天不滑冰」-> 正向 event 与 child promise 均严禁错绑到否定轮 B；
    // (2) 原话「我答应明天读故事」严禁通过「明天写故事」动作错位校验！
    assert.equal(
      userPromiseSupportedByText('明天写故事', '我答应明天', '明天', '我答应明天读故事'),
      false,
      'P1-02(R8): 孩子原话「读故事」绝不得支撑动作不一致的承诺「写故事」',
    );
    assert.equal(
      parseEpisodic(
        JSON.stringify({ promises: [{ by: 'child', content: '明天写故事', due_text: '明天', evidence: '我答应明天' }] }),
        [{ role: 'user', content: '我答应明天读故事' }],
        { sessionId: 'rtc', activePromises: [] },
      ),
      null,
      'P1-02(R8): parseEpisodic 必须拦截动作错位的孩子承诺',
    );

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    try {
      process.env.LLM_PROVIDER = 'deepseek';
      process.env.DEEPSEEK_API_KEY = 'mock-key';

      const SN_R8_02 = 'BJP00399990000000095';
      const ACCT_R8_02 = `device-${SN_R8_02}`;
      deviceRegistryStore.add(SN_R8_02, 'r8-p102-polarity');
      deviceRegistryStore.setAccountId(SN_R8_02, ACCT_R8_02);
      profileStore.upsertBasics(ACCT_R8_02, { nickname: '小滑', gender: '男孩' });

      const tkPolA = `sn-${SN_R8_02}-1797303010:1`;
      const pPolA = conversationStore.persistTurnByKey({
        accountId: ACCT_R8_02,
        sessionId: 'rtc',
        turnKey: tkPolA,
        userText: '我答应明天滑冰',
        assistantText: '好呀！',
      });
      const tkPolB = `sn-${SN_R8_02}-1797303011:1`;
      const pPolB = conversationStore.persistTurnByKey({
        accountId: ACCT_R8_02,
        sessionId: 'rtc',
        turnKey: tkPolB,
        userText: '我答应明天不滑冰',
        assistantText: '好的，休息一天也没关系。',
      });

      let retracted16b = false;
      globalThis.fetch = (async () => {
        if (!retracted16b) {
          retracted16b = true;
          const rr = await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R8_02}-1797303010`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({
                turn_key: tkPolA,
                user_text: '我答应明天滑冰',
                spoken_text: '',
                retract_turn: true,
              }),
            },
          );
          assert.equal(rr.status, 200);
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    events: ['明天滑冰'],
                    promises: [{ by: 'child', content: '明天滑冰', due_text: '明天', evidence: '我答应明天' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        ACCT_R8_02,
        [
          { role: 'user', content: '我答应明天滑冰', id: pPolA.userMsgId },
          { role: 'assistant', content: '好呀！', id: pPolA.assistantMsgId },
          { role: 'user', content: '我答应明天不滑冰', id: pPolB.userMsgId },
          { role: 'assistant', content: '好的，休息一天也没关系。', id: pPolB.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      const active16b = memoryItemStore.listByAccount(ACCT_R8_02).items.filter((i) => i.status === 'active');
      assert.equal(
        active16b.length,
        0,
        'P1-02(R8): 正向「明天滑冰」(event/promise) 严禁错绑到否定存活轮「我答应明天不滑冰」',
      );

      // 16c. P1-03(R8): 来源轮与兑现轮之间插入 260 轮（520 条消息 > 500 条旧窗口）普通对话后，撤回兑现轮仍必须精确定位并恢复有效历史承诺！
      const SN_R8_03 = 'BJP00399990000000096';
      const ACCT_R8_03 = `device-${SN_R8_03}`;
      deviceRegistryStore.add(SN_R8_03, 'r8-p103-deep-history');
      deviceRegistryStore.setAccountId(SN_R8_03, ACCT_R8_03);

      const tkDeepOrig = `sn-${SN_R8_03}-1797303100:1`;
      const pDeepOrig = conversationStore.persistTurnByKey({
        accountId: ACCT_R8_03,
        sessionId: 'rtc',
        turnKey: tkDeepOrig,
        userText: '以后讲海豚故事吗',
        assistantText: '我答应你下次给你讲海豚故事。',
      });
      memoryItemStore.addItems(ACCT_R8_03, [
        {
          type: 'promise',
          content: '下次讲海豚故事',
          subject: 'xiaoke',
          due_text: '下次',
          source_role: 'assistant',
          source_quote: '我答应你下次给你讲海豚故事',
          source_msg_id: '', // 模拟历史无 source_msg_id
          session_id: 'rtc',
        },
      ]);
      const dolphin = memoryItemStore.listActivePromises(ACCT_R8_03).find((p) => p.content === '下次讲海豚故事')!;
      assert.ok(dolphin);

      for (let i = 0; i < 260; i += 1) {
        conversationStore.persistTurnByKey({
          accountId: ACCT_R8_03,
          sessionId: 'rtc',
          turnKey: `sn-${SN_R8_03}-filler:${i}`,
          userText: `日常闲聊第${i}轮`,
          assistantText: `日常回复第${i}轮。`,
        });
      }
      const tkDeepFulfill = `sn-${SN_R8_03}-1797303999:1`;
      const pDeepFulfill = conversationStore.persistTurnByKey({
        accountId: ACCT_R8_03,
        sessionId: 'rtc',
        turnKey: tkDeepFulfill,
        userText: '讲海豚故事',
        assistantText: '蔚蓝大海里有一只聪明的小海豚，每天跃出水面和海鸥打招呼并护送迷路小鱼回家。',
      });
      memoryItemStore.resolvePromisesByIds(ACCT_R8_03, [dolphin.id], 'extractor', {
        userMsgId: pDeepFulfill.userMsgId,
        assistantMsgId: pDeepFulfill.assistantMsgId,
      });

      const retDeep = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R8_03}-1797303999`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkDeepFulfill,
            user_text: '讲海豚故事',
            spoken_text: '',
            retract_turn: true,
          }),
        },
      );
      assert.equal(retDeep.status, 200);
      const reopenedDolphin = memoryItemStore.listActivePromises(ACCT_R8_03).find((p) => p.id === dolphin.id)!;
      assert.ok(reopenedDolphin, 'P1-03(R8): 跨越 >250 轮（>500 条消息）的有效历史来源承诺绝不得被误撤回');
      assert.equal(reopenedDolphin.source_msg_id, pDeepOrig.assistantMsgId);

      // 16d. P1-07(R8): 第二条真实 SQLite 连接 BEGIN IMMEDIATE 写锁测试（同时覆盖认领前锁 + 半认领无墓碑态重试 + feedback.db 写锁重试）！
      const SN_R8_07 = 'BJP00399990000000097';
      const ACCT_R8_07 = `device-${SN_R8_07}`;
      deviceRegistryStore.add(SN_R8_07, 'r8-p107-sqlite-lock');
      deviceRegistryStore.setAccountId(SN_R8_07, ACCT_R8_07);

      globalThis.fetch = (async () =>
        new Response('data: {"choices":[{"delta":{"content":"收到你的吐槽啦"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })) as typeof fetch;

      // 子场景 A: 模拟「代次已 claim 但墓碑因 conversation.db 真实 BEGIN IMMEDIATE 写锁失败」后解锁同 turn_key 重试
      const genLock1 = armFeedback(ACCT_R8_07);
      const tkLock1 = `sn-${SN_R8_07}-1797304001:1`;
      // 先认领代次（模拟半完成态：claimed_turn_key=tkLock1，但 conversation_turn_state 尚无 excluded_feedback 墓碑）
      const halfClaim = conversationStore.claimFeedbackGenForTurn(ACCT_R8_07, genLock1, tkLock1);
      assert.equal(halfClaim.status, 'claimed_new');

      const lockConn = new DatabaseSync(process.env.CONVERSATION_DB_PATH!);
      lockConn.exec('BEGIN IMMEDIATE');
      let lockedRespStatus = 0;
      try {
        const lockedRes = await app.request(
          `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R8_07}-1797304001`,
          {
            method: 'POST',
            headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tkLock1 },
            body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '我想吐槽你的语速太快了' }] }),
          },
        );
        lockedRespStatus = lockedRes.status;
      } finally {
        lockConn.exec('ROLLBACK');
        lockConn.close();
      }
      assert.equal(lockedRespStatus, 500, '真实 SQLite BEGIN IMMEDIATE 写锁期间必须返回 HTTP 500');
      assert.equal(feedbackStore.list(ACCT_R8_07).length, 0);

      // 解锁后使用相同 turn_key 重试 /chat/completions -> 必须恢复 genLock1、落盘 1 条反馈、0 条普通对话！
      const retryAfterUnlock = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R8_07}-1797304001`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tkLock1 },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '我想吐槽你的语速太快了' }] }),
        },
      );
      assert.equal(retryAfterUnlock.status, 200);
      assert.equal(
        retryAfterUnlock.headers.get('x-xiaoke-feedback-gen'),
        String(genLock1),
        'P1-07(R8): 解锁重试必须恢复原已认领代次而非降级为 0',
      );
      await retryAfterUnlock.text();
      assert.equal(
        feedbackStore.list(ACCT_R8_07).filter((f) => f.text.includes('我想吐槽你的语速太快了')).length,
        1,
        'P1-07(R8): 解锁重试后反馈记录数必须为 1',
      );
      assert.equal(
        conversationStore.list({ accountId: ACCT_R8_07, limit: 20 }).length,
        0,
        'P1-07(R8): 解锁重试后严禁将吐槽写入普通对话库',
      );

      // 16e. P1-08(R8): 已完整建档设备、仅在 SQLite extract_llm_config 配有密钥（环境变量无任何 API Key），
      // 冷缓存首次读 extract_llm_config 注入 SQLITE_BUSY -> 必须在 claim 前拦截返 500，重试后抽取精确执行 1 次！
      const SN_R8_08 = 'BJP00399990000000098';
      const ACCT_R8_08 = `device-${SN_R8_08}`;
      deviceRegistryStore.add(SN_R8_08, 'r8-p108-cold-extract-cfg');
      deviceRegistryStore.setAccountId(SN_R8_08, ACCT_R8_08);
      profileStore.upsertBasics(ACCT_R8_08, { nickname: '满档娃', gender: '女孩', birthday: '2019-06' }); // needsOnboarding = false!

      // 清空 env API Key，仅通过 SQLite extract_llm_config 提供抽取配置，并将内存缓存置为冷态 undefined
      delete process.env.DEEPSEEK_API_KEY;
      extractLlmStore.set({
        provider: 'deepseek',
        base_url: 'https://api.deepseek.com/v1',
        model: 'deepseek-v4-flash',
        api_key: 'sqlite-only-extract-key',
      });
      (extractLlmStore as unknown as { cache: unknown }).cache = undefined;

      let extractCalls16e = 0;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const authHdr = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
        if (authHdr === 'Bearer sqlite-only-extract-key') {
          extractCalls16e += 1;
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify({}) } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const origCfgGet = extractLlmStore.get.bind(extractLlmStore);
      let failColdCfgOnce = true;
      (extractLlmStore as unknown as { get: typeof extractLlmStore.get }).get = () => {
        if (failColdCfgOnce) {
          failColdCfgOnce = false;
          throw new Error('SQLITE_BUSY: simulated cold extract_llm_config lock');
        }
        return origCfgGet();
      };
      try {
        const tkColdCfg = `sn-${SN_R8_08}-1797304010:1`;
        const coldPayload = JSON.stringify({
          turn_key: tkColdCfg,
          user_text: '我今天在学校学会了折纸飞机',
          assistant_text: '哇，折纸飞机飞得高不高呀！',
          history: [],
        });
        const cold1 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R8_08}-1797304010`,
          { method: 'POST', headers: AUTH_HEADERS, body: coldPayload },
        );
        assert.equal(cold1.status, 500, 'P1-08(R8): 冷缓存读 extract_llm_config 抛 SQLITE_BUSY 必须在 claim 前拦截返回 500');
        assert.equal(
          conversationStore.canClaimTurnSideEffects(ACCT_R8_08, tkColdCfg),
          true,
          'P1-08(R8): 拦截后 side_effects_claimed 必须仍为 0（可重试认领）',
        );

        const cold2 = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R8_08}-1797304010`,
          { method: 'POST', headers: AUTH_HEADERS, body: coldPayload },
        );
        assert.equal(cold2.status, 200);
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(extractCalls16e, 1, 'P1-08(R8): 重试成功后必须使用 SQLite 抽取密钥精确执行 1 次抽取');
      } finally {
        (extractLlmStore as unknown as { get: typeof extractLlmStore.get }).get = origCfgGet;
        extractLlmStore.clear();
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 17. [Round-9 Codex 终审 4 项 P1 实测复现与根治回归]
  {
    const { DatabaseSync } = await import('node:sqlite');
    const { assistantPromiseSupportedBySpoken, userPromiseSupportedByText } = await import('../src/memory-item-store.js');
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');
    const { profileStore } = await import('../src/profile-store.js');

    // 17a. P1-01(R9): 否定作用对象绑定（「我答应你明天不讲故事只唱歌。」绝不支撑「明天不唱歌」）+ 后续取消分句否决（「明天讲故事，还是算了吧。」必须拒绝）
    assert.equal(
      assistantPromiseSupportedBySpoken('明天不唱歌', '我答应你明天', '明天', '我答应你明天不讲故事只唱歌。'),
      false,
      'P1-01(R9): 否定作用对象为「讲故事」而「唱歌」为正向时，绝不支撑「明天不唱歌」',
    );
    assert.equal(
      assistantPromiseSupportedBySpoken('明天讲故事', '明天讲故事', '明天', '明天讲故事，还是算了吧。'),
      false,
      'P1-01(R9): 后续紧跟「还是算了吧」撤销分句时必须否决整条承诺',
    );
    assert.equal(
      assistantPromiseSupportedBySpoken('明天讲故事', '我答应你明天讲故事', '明天', '我答应你明天讲故事。不对，明天不讲故事了。'),
      false,
      'P1-01(R9): 后一句改口否定同一动作宾语时必须否决整条承诺',
    );

    const tkSingNeg = `sn-${SN}-1797305001:1`;
    const pSingNeg = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkSingNeg,
      userText: '明天唱歌吗',
      assistantText: '我答应你明天不讲故事只唱歌。我们一起唱儿歌吧。',
    });
    memoryItemStore.addItems(ACCOUNT, [
      {
        type: 'promise',
        content: '明天不唱歌',
        subject: 'xiaoke',
        due_text: '明天',
        source_role: 'assistant',
        source_quote: '我答应你明天',
        source_msg_id: pSingNeg.assistantMsgId,
        session_id: 'rtc',
      },
    ]);
    const rSingNeg = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797305001`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tkSingNeg,
          user_text: '明天唱歌吗',
          spoken_text: '我答应你明天不讲故事只唱歌。',
          generated_text: '我答应你明天不讲故事只唱歌。我们一起唱儿歌吧。',
        }),
      },
    );
    assert.equal(rSingNeg.status, 200);
    const jSingNeg = (await rSingNeg.json()) as { retractedMemory: number };
    assert.equal(jSingNeg.retractedMemory, 1);
    assert.equal(
      memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天不唱歌'),
      false,
      'P1-01(R9): /internal/spoken-truncate 必须撤回错误绑定否定作用对象的「明天不唱歌」',
    );

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 17b. P1-02(R9):
      // (1) 撤回轮「我答应明天不游泳只滑冰」vs 存活轮「我答应明天不滑冰只游泳」-> 否定对象互换严禁错绑 event 或 promise！
      // (2) 撤回轮「明天写童话故事」vs 存活轮「明天读童话故事」-> 超过 3 字的长事实动作不同也严禁凭 4/5 重合度错绑！
      assert.equal(
        userPromiseSupportedByText('明天不游泳只滑冰', '我答应明天', '明天', '我答应明天不滑冰只游泳'),
        false,
        'P1-02(R9): 否定对象互换必须拒绝孩子承诺',
      );

      const SN_R9_02 = 'BJP00399990000000099';
      const ACCT_R9_02 = `device-${SN_R9_02}`;
      deviceRegistryStore.add(SN_R9_02, 'r9-p102-swap-and-verb');
      deviceRegistryStore.setAccountId(SN_R9_02, ACCT_R9_02);
      profileStore.upsertBasics(ACCT_R9_02, { nickname: '小童', gender: '女孩' });

      const tkSwapA = `sn-${SN_R9_02}-1797305010:1`;
      const pSwapA = conversationStore.persistTurnByKey({
        accountId: ACCT_R9_02,
        sessionId: 'rtc',
        turnKey: tkSwapA,
        userText: '我答应明天不游泳只滑冰',
        assistantText: '好呀！',
      });
      const tkSwapB = `sn-${SN_R9_02}-1797305011:1`;
      const pSwapB = conversationStore.persistTurnByKey({
        accountId: ACCT_R9_02,
        sessionId: 'rtc',
        turnKey: tkSwapB,
        userText: '我答应明天不滑冰只游泳',
        assistantText: '游泳也很棒！',
      });
      const tkWriteC = `sn-${SN_R9_02}-1797305012:1`;
      const pWriteC = conversationStore.persistTurnByKey({
        accountId: ACCT_R9_02,
        sessionId: 'rtc',
        turnKey: tkWriteC,
        userText: '明天写童话故事',
        assistantText: '期待你的童话！',
      });
      const tkReadD = `sn-${SN_R9_02}-1797305013:1`;
      const pReadD = conversationStore.persistTurnByKey({
        accountId: ACCT_R9_02,
        sessionId: 'rtc',
        turnKey: tkReadD,
        userText: '明天读童话故事',
        assistantText: '读童话真好！',
      });

      let retracted17b = false;
      globalThis.fetch = (async () => {
        if (!retracted17b) {
          retracted17b = true;
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R9_02}-1797305010`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({
                turn_key: tkSwapA,
                user_text: '我答应明天不游泳只滑冰',
                spoken_text: '',
                retract_turn: true,
              }),
            },
          );
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R9_02}-1797305012`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({
                turn_key: tkWriteC,
                user_text: '明天写童话故事',
                spoken_text: '',
                retract_turn: true,
              }),
            },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    events: ['明天不游泳只滑冰', '明天写童话故事'],
                    promises: [{ by: 'child', content: '明天不游泳只滑冰', due_text: '明天', evidence: '我答应明天' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        ACCT_R9_02,
        [
          { role: 'user', content: '我答应明天不游泳只滑冰', id: pSwapA.userMsgId },
          { role: 'assistant', content: '好呀！', id: pSwapA.assistantMsgId },
          { role: 'user', content: '我答应明天不滑冰只游泳', id: pSwapB.userMsgId },
          { role: 'assistant', content: '游泳也很棒！', id: pSwapB.assistantMsgId },
          { role: 'user', content: '明天写童话故事', id: pWriteC.userMsgId },
          { role: 'assistant', content: '期待你的童话！', id: pWriteC.assistantMsgId },
          { role: 'user', content: '明天读童话故事', id: pReadD.userMsgId },
          { role: 'assistant', content: '读童话真好！', id: pReadD.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      const active17b = memoryItemStore.listByAccount(ACCT_R9_02).items.filter((i) => i.status === 'active');
      assert.equal(
        active17b.length,
        0,
        'P1-02(R9): 否定作用对象互换或长事实动作不同均严禁错绑落库（预期 active=0）',
      );

      // 17c. P1-03(R9): 原始有效来源含控制标记「我答应你下次给你讲[[DEV:6]]海豚故事。」且存在无控制标记否定干扰轮「今天不给你讲海豚故事。」时，
      // 撤回兑现轮必须穿透控制标记精确恢复并回填原始有效来源 ID！
      const SN_R9_03 = 'BJP00399990000000100';
      const ACCT_R9_03 = `device-${SN_R9_03}`;
      deviceRegistryStore.add(SN_R9_03, 'r9-p103-dev-marker-origin');
      deviceRegistryStore.setAccountId(SN_R9_03, ACCT_R9_03);

      const pDevOrig = conversationStore.persistTurnByKey({
        accountId: ACCT_R9_03,
        sessionId: 'rtc',
        turnKey: `sn-${SN_R9_03}-1797305101:1`,
        userText: '下次讲海豚吗',
        assistantText: '我答应你下次给你讲[[DEV:6]]海豚故事。',
      });
      conversationStore.persistTurnByKey({
        accountId: ACCT_R9_03,
        sessionId: 'rtc',
        turnKey: `sn-${SN_R9_03}-1797305102:1`,
        userText: '今天讲吗',
        assistantText: '今天不给你讲海豚故事。',
      });
      memoryItemStore.addItems(ACCT_R9_03, [
        {
          type: 'promise',
          content: '下次讲海豚故事',
          subject: 'xiaoke',
          due_text: '下次',
          source_role: 'assistant',
          source_quote: '给你讲海豚故事',
          source_msg_id: '',
          session_id: 'rtc',
        },
      ]);
      const devDolphin = memoryItemStore.listActivePromises(ACCT_R9_03).find((p) => p.content === '下次讲海豚故事')!;
      assert.ok(devDolphin);
      const tkDevFulfill = `sn-${SN_R9_03}-1797305103:1`;
      const pDevFulfill = conversationStore.persistTurnByKey({
        accountId: ACCT_R9_03,
        sessionId: 'rtc',
        turnKey: tkDevFulfill,
        userText: '讲海豚故事',
        assistantText: '大海深处有一只爱唱歌的小海豚每天陪着小海龟穿越珊瑚礁寻找珍珠。',
      });
      memoryItemStore.resolvePromisesByIds(ACCT_R9_03, [devDolphin.id], 'extractor', {
        userMsgId: pDevFulfill.userMsgId,
        assistantMsgId: pDevFulfill.assistantMsgId,
      });
      const retDev = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R9_03}-1797305103`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({ turn_key: tkDevFulfill, user_text: '讲海豚故事', spoken_text: '', retract_turn: true }),
        },
      );
      assert.equal(retDev.status, 200);
      const reopenedDevDolphin = memoryItemStore.listActivePromises(ACCT_R9_03).find((p) => p.id === devDolphin.id)!;
      assert.ok(reopenedDevDolphin, 'P1-03(R9): 含 [[DEV:6]] 控制标记的真实来源绝不得被干扰轮遮蔽误撤回');
      assert.equal(reopenedDevDolphin.source_msg_id, pDevOrig.assistantMsgId);

      // 17d. P1-07(R9):
      // (1) 空白消息 "   " 绝不探测、认领或核销吐槽开关，后续真实吐槽 "语速太快了" 必须正常落盘 1 条反馈！
      // (2) 同 turn_key 并发交错（B 已认领但写墓碑遇真实 SQLite 锁失败，随后 A 进入原子 resolveOrClaimLiveFeedbackForTurn）绝不降级为普通对话！
      const SN_R9_07 = 'BJP00399990000000101';
      const ACCT_R9_07 = `device-${SN_R9_07}`;
      deviceRegistryStore.add(SN_R9_07, 'r9-p107-blank-and-race');
      deviceRegistryStore.setAccountId(SN_R9_07, ACCT_R9_07);

      globalThis.fetch = (async () =>
        new Response('data: {"choices":[{"delta":{"content":"收到吐槽"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })) as typeof fetch;

      const genBlank = armFeedback(ACCT_R9_07);
      const tkBlank = `sn-${SN_R9_07}-1797305201:1`;
      const blankRes = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R9_07}-1797305201`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tkBlank },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '   ' }] }),
        },
      );
      assert.equal(blankRes.status, 200);
      assert.equal(blankRes.headers.get('x-xiaoke-feedback-gen'), '0', '空白消息不得消耗或绑定吐槽代次');
      await blankRes.text();
      assert.equal(peekFeedbackArmGen(ACCT_R9_07), genBlank, '空白消息后吐槽开关必须仍处于未消费活跃态');
      assert.equal(feedbackStore.list(ACCT_R9_07).length, 0);

      // 紧接着同一 turn_key 发送真实吐槽 "语速太快了" -> 必须成功认领 genBlank 并写入 1 条反馈！
      const realAfterBlank = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R9_07}-1797305201`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tkBlank },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '语速太快了' }] }),
        },
      );
      assert.equal(realAfterBlank.status, 200);
      assert.equal(realAfterBlank.headers.get('x-xiaoke-feedback-gen'), String(genBlank));
      await realAfterBlank.text();
      assert.equal(
        feedbackStore.list(ACCT_R9_07).filter((f) => f.text.includes('语速太快了')).length,
        1,
        'P1-07(R9): 空白消息后的真实吐槽必须精确落盘 1 条反馈',
      );
      assert.equal(conversationStore.list({ accountId: ACCT_R9_07, limit: 20 }).length, 0);

      // 同 turn_key 并发交错模拟：请求 B 已在账本认领 tkRace，但写墓碑因锁失败；请求 A 并发进入 /chat/completions（以及尝试直接调 persistTurnByKey）
      const genRace = armFeedback(ACCT_R9_07);
      const tkRace = `sn-${SN_R9_07}-1797305202:1`;
      const origMark = conversationStore.markTurnExcludedFeedback.bind(conversationStore);
      let lockConnRace: InstanceType<typeof DatabaseSync> | null = new DatabaseSync(process.env.CONVERSATION_DB_PATH!);
      let blockFirstTombstone = true;
      (conversationStore as unknown as { markTurnExcludedFeedback: typeof conversationStore.markTurnExcludedFeedback }).markTurnExcludedFeedback =
        (...args) => {
          if (blockFirstTombstone) {
            blockFirstTombstone = false;
            lockConnRace!.exec('BEGIN IMMEDIATE');
            try {
              return origMark(...args); // 触发真实 SQLITE_BUSY!
            } finally {
              lockConnRace!.exec('ROLLBACK');
              lockConnRace!.close();
              lockConnRace = null;
            }
          }
          return origMark(...args);
        };
      try {
        const reqB = await app.request(
          `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R9_07}-1797305202`,
          {
            method: 'POST',
            headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tkRace },
            body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '我想吐槽你的语速太快了' }] }),
          },
        );
        assert.equal(reqB.status, 500);

        // 即使极端情况下有并发普通 persistTurnByKey 直接打进来，二道防线也必须硬拦截！
        const directPersistBlocked = conversationStore.persistTurnByKey({
          accountId: ACCT_R9_07,
          sessionId: 'rtc',
          turnKey: tkRace,
          userText: '我想吐槽你的语速太快了',
          assistantText: '收到吐槽',
        });
        assert.equal(directPersistBlocked.persisted, false);
        assert.equal(directPersistBlocked.terminalBlocked, true);

        const reqA = await app.request(
          `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R9_07}-1797305202`,
          {
            method: 'POST',
            headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tkRace },
            body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '我想吐槽你的语速太快了' }] }),
          },
        );
        assert.equal(reqA.status, 200);
        assert.equal(reqA.headers.get('x-xiaoke-feedback-gen'), String(genRace));
        await reqA.text();
        assert.equal(
          feedbackStore.list(ACCT_R9_07).filter((f) => f.text.includes('我想吐槽你的语速太快了')).length,
          1,
          'P1-07(R9): 同键并发恢复后必须精确写入 1 条反馈',
        );
        assert.equal(
          conversationStore.list({ accountId: ACCT_R9_07, limit: 20 }).length,
          0,
          'P1-07(R9): 同键并发绝不泄漏任何吐槽进普通对话库',
        );
      } finally {
        if (lockConnRace) {
          try {
            lockConnRace.close();
          } catch {
            /* ignore */
          }
        }
        (conversationStore as unknown as { markTurnExcludedFeedback: typeof conversationStore.markTurnExcludedFeedback }).markTurnExcludedFeedback =
          origMark;
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 18. [Round-10 Codex 终审 5 个对抗反例完整复现与根治回归]
  {
    const { assistantPromiseSupportedBySpoken, userPromiseSupportedByText } = await import('../src/memory-item-store.js');
    const { armFeedback } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');
    const { profileStore } = await import('../src/profile-store.js');

    // 18a. P1-01-A(R10): 否定作用域按独立动作切分（「不讲故事要唱歌」「不滑冰要游泳」「不滑冰游泳」均不得将否定传播到后一动作）
    assert.equal(
      assistantPromiseSupportedBySpoken('明天不唱歌', '我答应你明天', '明天', '我答应你明天不讲故事要唱歌。'),
      false,
      'P1-01-A(R10): 「不讲故事要唱歌」中「要唱歌」为正向动作，绝不支撑「明天不唱歌」',
    );
    assert.equal(
      assistantPromiseSupportedBySpoken('明天不唱歌', '我答应你明天', '明天', '我答应你明天不讲故事唱歌。'),
      false,
      'P1-01-A(R10): 无连接词串联「不讲故事唱歌」同样绝不把否定传播到「唱歌」',
    );
    assert.equal(
      userPromiseSupportedByText('明天不游泳', '我答应明天', '明天', '我答应明天不滑冰要游泳'),
      false,
      'P1-01-A(R10): 孩子承诺「不滑冰要游泳」绝不支撑「明天不游泳」',
    );

    // 18b. P1-01-B(R10): 双向极性改口检测（负向承诺被后续正向改口「我答应你明天不唱歌。不对，明天还是唱歌。」必须撤销！）
    assert.equal(
      assistantPromiseSupportedBySpoken('明天不唱歌', '我答应你明天不唱歌', '明天', '我答应你明天不唱歌。不对，明天还是唱歌。'),
      false,
      'P1-01-B(R10): 负向承诺被后续正向改口「不对，明天还是唱歌」后必须判 false',
    );
    const tkRevPos = `sn-${SN}-1797306001:1`;
    const pRevPos = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkRevPos,
      userText: '明天不唱歌吗',
      assistantText: '我答应你明天不唱歌。不对，明天还是唱歌。我们唱小星星吧。',
    });
    memoryItemStore.addItems(ACCOUNT, [
      {
        type: 'promise',
        content: '明天不唱歌',
        subject: 'xiaoke',
        due_text: '明天',
        source_role: 'assistant',
        source_quote: '我答应你明天不唱歌',
        source_msg_id: pRevPos.assistantMsgId,
        session_id: 'rtc',
      },
    ]);
    const rRevPos = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797306001`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tkRevPos,
          user_text: '明天不唱歌吗',
          spoken_text: '我答应你明天不唱歌。不对，明天还是唱歌。',
          generated_text: '我答应你明天不唱歌。不对，明天还是唱歌。我们唱小星星吧。',
        }),
      },
    );
    assert.equal(rRevPos.status, 200);
    const jRevPos = (await rRevPos.json()) as { action: string; retractedMemory: number };
    assert.equal(jRevPos.action, 'truncated');
    assert.equal(jRevPos.retractedMemory, 1, 'P1-01-B(R10): 负向承诺被正向改口后 /internal/spoken-truncate 必须撤回');
    assert.equal(
      memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === '明天不唱歌'),
      false,
    );

    // 18c. P1-02(R10): 严禁跨独立动作借用宾语（「明天写作业，读童话故事」/ 句号 / 无逗号均绝不得绑定 event/concern「明天写童话故事」）
    for (const sep of ['，', '。', '']) {
      const itemsCheck = [
        { type: 'event' as const, content: '明天写童话故事' },
        { type: 'concern' as const, content: '明天写童话故事' },
      ];
      attachSourceIds(ACCOUNT, itemsCheck, [{ id: 'B', role: 'user', content: `明天写作业${sep}读童话故事` }]);
      assert.equal(itemsCheck[0]!.source_msg_id, '', `P1-02(R10): event 不得跨分隔符(${JSON.stringify(sep)})借用动作与宾语`);
      assert.equal(itemsCheck[1]!.source_msg_id, '', `P1-02(R10): concern 不得跨分隔符(${JSON.stringify(sep)})借用动作与宾语`);
    }

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 完整复现 Round-9 飞行期撤回双反例：预期 active = 0
      const SN_R10_02 = 'BJP00399990000000102';
      const ACCT_R10_02 = `device-${SN_R10_02}`;
      deviceRegistryStore.add(SN_R10_02, 'r10-p102-cross-verb');
      deviceRegistryStore.setAccountId(SN_R10_02, ACCT_R10_02);
      profileStore.upsertBasics(ACCT_R10_02, { nickname: '小书', gender: '男孩' });

      const tkA = `sn-${SN_R10_02}-1797306010:1`;
      const pA = conversationStore.persistTurnByKey({
        accountId: ACCT_R10_02,
        sessionId: 'rtc',
        turnKey: tkA,
        userText: '我答应明天不游泳',
        assistantText: '好呀。',
      });
      const tkB = `sn-${SN_R10_02}-1797306011:1`;
      const pB = conversationStore.persistTurnByKey({
        accountId: ACCT_R10_02,
        sessionId: 'rtc',
        turnKey: tkB,
        userText: '我答应明天不滑冰要游泳',
        assistantText: '游泳好棒！',
      });
      const tkC = `sn-${SN_R10_02}-1797306012:1`;
      const pC = conversationStore.persistTurnByKey({
        accountId: ACCT_R10_02,
        sessionId: 'rtc',
        turnKey: tkC,
        userText: '明天写童话故事',
        assistantText: '加油写！',
      });
      const tkD = `sn-${SN_R10_02}-1797306013:1`;
      const pD = conversationStore.persistTurnByKey({
        accountId: ACCT_R10_02,
        sessionId: 'rtc',
        turnKey: tkD,
        userText: '明天写作业，读童话故事',
        assistantText: '安排真好！',
      });

      let retracted18c = false;
      globalThis.fetch = (async () => {
        if (!retracted18c) {
          retracted18c = true;
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R10_02}-1797306010`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不游泳', spoken_text: '', retract_turn: true }),
            },
          );
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R10_02}-1797306012`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tkC, user_text: '明天写童话故事', spoken_text: '', retract_turn: true }),
            },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    events: ['明天不游泳', '明天写童话故事'],
                    promises: [{ by: 'child', content: '明天不游泳', due_text: '明天', evidence: '我答应明天' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        ACCT_R10_02,
        [
          { role: 'user', content: '我答应明天不游泳', id: pA.userMsgId },
          { role: 'assistant', content: '好呀。', id: pA.assistantMsgId },
          { role: 'user', content: '我答应明天不滑冰要游泳', id: pB.userMsgId },
          { role: 'assistant', content: '游泳好棒！', id: pB.assistantMsgId },
          { role: 'user', content: '明天写童话故事', id: pC.userMsgId },
          { role: 'assistant', content: '加油写！', id: pC.assistantMsgId },
          { role: 'user', content: '明天写作业，读童话故事', id: pD.userMsgId },
          { role: 'assistant', content: '安排真好！', id: pD.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      const active18c = memoryItemStore.listByAccount(ACCT_R10_02).items.filter((i) => i.status === 'active');
      assert.equal(active18c.length, 0, 'P1-02(R10): 飞行期撤回后严禁跨动作或跨谓词恢复任何错误记忆（预期 active=0）');

      // 18d. P1-07-A(R10): 空白投机请求（同 spec_req_id=S 发送 "   "）严禁覆盖已绑定的有效吐槽代次 G！
      const SN_R10_07A = 'BJP00399990000000103';
      const ACCT_R10_07A = `device-${SN_R10_07A}`;
      deviceRegistryStore.add(SN_R10_07A, 'r10-p107a-blank-spec');
      deviceRegistryStore.setAccountId(SN_R10_07A, ACCT_R10_07A);

      globalThis.fetch = (async () =>
        new Response('data: {"choices":[{"delta":{"content":"收到吐槽"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })) as typeof fetch;

      const genSpecBlank = armFeedback(ACCT_R10_07A);
      const sharedSpecId = `spec-${SN_R10_07A}-1797306020-1`;
      const sp1 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R10_07A}-1797306020`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': sharedSpecId },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '语速太快了' }] }),
        },
      );
      assert.equal(sp1.headers.get('x-xiaoke-feedback-gen'), String(genSpecBlank));
      await sp1.text();

      const spBlank = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R10_07A}-1797306020`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': sharedSpecId },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '   ' }] }),
        },
      );
      await spBlank.text();
      assert.equal(
        conversationStore.lookupSpecFeedbackStateInDb(ACCT_R10_07A, sharedSpecId),
        genSpecBlank,
        'P1-07-A(R10): 空白投机请求后 SQLite 绑定必须保持原有效代次 G 而非被覆盖为 0',
      );

      const spSettle = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R10_07A}-1797306020`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            spec_req_id: sharedSpecId, // 故意不传 turn_key 与 feedback_gen，纯走 SQLite spec_req_id 绑定恢复
            user_text: '语速太快了',
            assistant_text: '收到吐槽',
            history: [],
          }),
        },
      );
      assert.equal(spSettle.status, 200);
      const spSettleJson = (await spSettle.json()) as { persisted: boolean; memory_excluded: boolean; reason: string };
      assert.equal(spSettleJson.persisted, false);
      assert.equal(spSettleJson.memory_excluded, true);
      assert.equal(spSettleJson.reason, 'feedback');
      assert.equal(feedbackStore.list(ACCT_R10_07A).length, 1);
      assert.equal(conversationStore.list({ accountId: ACCT_R10_07A, limit: 20 }).length, 0);

      // 18e. P1-07-B(R10): 逆序竞态（A1 普通 persistTurnByKey 先落库尚未 claim -> B1 同键吐槽认领成功但墓碑锁失败 -> A2/A3 尝试 claim 副作用）
      // canClaimTurnSideEffects、claimTurnSideEffects 与 buildVerifiedMemoryWindow 必须全部排除该已认领轮，0 次抽取！
      const SN_R10_07B = 'BJP00399990000000104';
      const ACCT_R10_07B = `device-${SN_R10_07B}`;
      deviceRegistryStore.add(SN_R10_07B, 'r10-p107b-reverse-race');
      deviceRegistryStore.setAccountId(SN_R10_07B, ACCT_R10_07B);
      profileStore.upsertBasics(ACCT_R10_07B, {}); // needsOnboarding = true

      const tkRevRace = `sn-${SN_R10_07B}-1797306030:1`;
      // A1: 普通落库已完成（deferSideEffectsClaim: true -> side_effects_claimed = 0）
      const a1 = conversationStore.persistTurnByKey({
        accountId: ACCT_R10_07B,
        sessionId: 'rtc',
        turnKey: tkRevRace,
        userText: '这句其实是吐槽原文不能进抽取',
        assistantText: '收到',
        deferSideEffectsClaim: true,
      });
      assert.equal(a1.persisted, true);

      // B1: 同键吐槽成功认领（模拟 B2 写墓碑遇 SQLITE_BUSY 尚未把 state 改成 excluded_feedback）
      const genRevRace = armFeedback(ACCT_R10_07B);
      const b1 = conversationStore.claimFeedbackGenForTurn(ACCT_R10_07B, genRevRace, tkRevRace);
      assert.equal(b1.status, 'claimed_new');

      // A2 / A3: 普通结算继续尝试检查和领取副作用执行权，以及构建抽取窗口 -> 必须全部返回 false / 空窗口！
      assert.equal(
        conversationStore.canClaimTurnSideEffects(ACCT_R10_07B, tkRevRace),
        false,
        'P1-07-B(R10): 已被吐槽认领的轮次 canClaimTurnSideEffects 必须返回 false',
      );
      assert.equal(
        conversationStore.claimTurnSideEffects(ACCT_R10_07B, tkRevRace),
        false,
        'P1-07-B(R10): 已被吐槽认领的轮次原子 claimTurnSideEffects 必须返回 false',
      );
      assert.equal(
        conversationStore.buildVerifiedMemoryWindow(ACCT_R10_07B, 16).length,
        0,
        'P1-07-B(R10): 可信抽取窗口必须自动剔除已被吐槽账本认领的轮次',
      );

      let extractionCalls18e = 0;
      globalThis.fetch = (async () => {
        extractionCalls18e += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
      }) as typeof fetch;

      // 此时普通 /internal/speculative-persist 再次并发到达，会自动识别已认领吐槽代次并补齐墓碑与反馈落库，零抽取调用！
      const settleAfterRace = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R10_07B}-1797306030`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkRevRace,
            user_text: '这句其实是吐槽原文不能进抽取',
            assistant_text: '收到',
            history: [],
          }),
        },
      );
      assert.equal(settleAfterRace.status, 200);
      const settleAfterRaceJson = (await settleAfterRace.json()) as { persisted: boolean; reason: string };
      assert.equal(settleAfterRaceJson.persisted, false);
      assert.equal(settleAfterRaceJson.reason, 'feedback');
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(extractionCalls18e, 0, 'P1-07-B(R10): 逆序竞态全程不得触发任何建档或记忆抽取');
      assert.equal(feedbackStore.list(ACCT_R10_07B).length, 1);
      assert.equal(conversationStore.list({ accountId: ACCT_R10_07B, limit: 20 }).length, 0);
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 19. [Round-11 Codex 终审 5 项最小必修完整复现与根治回归]
  {
    const { DatabaseSync } = await import('node:sqlite');
    const { assistantPromiseSupportedBySpoken, userPromiseSupportedByText } = await import('../src/memory-item-store.js');
    const { armFeedback } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');
    const { profileStore } = await import('../src/profile-store.js');
    const { readParentConversations, parentConversationSummary } = await import('../src/parent-conversations.js');

    // 19a. P1-01-A(R11): 重叠动词（「画画」「看看」「玩玩」）后的独立动作边界切分（「不画画去游泳」「不画画唱歌」均不得将否定穿透到后一动作）
    assert.equal(
      assistantPromiseSupportedBySpoken('明天不游泳', '我答应你明天', '明天', '我答应你明天不画画去游泳。'),
      false,
      'P1-01-A(R11): 「不画画去游泳」绝不得支撑「明天不游泳」',
    );
    assert.equal(
      userPromiseSupportedByText('明天不游泳', '我答应明天', '明天', '我答应明天不画画去游泳'),
      false,
      'P1-01-A(R11): 孩子承诺「不画画去游泳」绝不得支撑「明天不游泳」',
    );
    assert.equal(
      assistantPromiseSupportedBySpoken('明天不唱歌', '我答应你明天', '明天', '我答应你明天不画画唱歌。'),
      false,
      'P1-01-A(R11): 「不画画唱歌」绝不得支撑「明天不唱歌」',
    );

    // 真实 /internal/spoken-truncate 链路验证「不画画去游泳」撤回
    const tkRedup = `sn-${SN}-1797307001:1`;
    const pRedup = conversationStore.persistTurnByKey({
      accountId: ACCOUNT,
      sessionId: 'rtc',
      turnKey: tkRedup,
      userText: '明天游泳吗',
      assistantText: '我答应你明天不画画去游泳。记得带泳镜哦。',
    });
    memoryItemStore.addItems(ACCOUNT, [
      {
        type: 'promise',
        content: '明天不游泳',
        subject: 'xiaoke',
        due_text: '明天',
        source_role: 'assistant',
        source_quote: '我答应你明天',
        source_msg_id: pRedup.assistantMsgId,
        session_id: 'rtc',
      },
    ]);
    const rRedup = await app.request(
      `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797307001`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tkRedup,
          user_text: '明天游泳吗',
          spoken_text: '我答应你明天不画画去游泳。',
          generated_text: '我答应你明天不画画去游泳。记得带泳镜哦。',
        }),
      },
    );
    assert.equal(rRedup.status, 200);
    assert.equal(((await rRedup.json()) as { retractedMemory: number }).retractedMemory, 1);

    // 19b. P1-01-B(R11): 省略宾语/数量词/副词双向改口（「不再讲了」「唱一首吧」必须撤回），同时不同时间范围（「明天不唱歌。后天再唱歌。」）绝不误杀！
    for (const [idx, c, q, spk, wantRetract] of [
      [1, '明天讲故事', '我答应你明天讲故事', '我答应你明天讲故事。不对，明天不再讲了。', 1],
      [2, '明天不唱歌', '我答应你明天不唱歌', '我答应你明天不唱歌。不对，明天还是唱一首吧。', 1],
      [3, '明天不唱歌', '我答应你明天不唱歌', '我答应你明天不唱歌。后天再唱歌。', 0],
    ] as const) {
      const tkCase = `sn-${SN}-179730701${idx}:1`;
      const fullGen = `${spk}好不好呀。`;
      const pCase = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkCase,
        userText: '约定测试',
        assistantText: fullGen,
      });
      // 确保前序用例已清理同名项以避免 UNIQUE 冲突
      for (const old of memoryItemStore.listByAccount(ACCOUNT).items.filter((x) => x.content === c)) {
        memoryItemStore.hardDelete(old.id);
      }
      memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: c,
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: q,
          source_msg_id: pCase.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      const rCase = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-179730701${idx}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkCase,
            user_text: '约定测试',
            spoken_text: spk,
            generated_text: fullGen,
          }),
        },
      );
      assert.equal(rCase.status, 200);
      const jCase = (await rCase.json()) as { retractedMemory: number };
      assert.equal(jCase.retractedMemory, wantRetract, `P1-01-B(R11) case #${idx} (${spk}) retractedMemory 不符`);
      assert.equal(
        memoryItemStore.listActivePromises(ACCOUNT).some((p) => p.content === c),
        wantRetract === 0,
        `P1-01-B(R11) case #${idx} active 状态不符`,
      );
    }

    // 19c. P1-02(R11): 并列独立动作（「写作业和读童话故事」「写作业朗诵童话故事」）强制切分 + 飞行期撤回预期 active=0
    for (const ut of ['明天写作业和读童话故事', '明天写作业朗诵童话故事', '明天写作业或读童话故事']) {
      const itemsCheck = [
        { type: 'event' as const, content: '明天写童话故事' },
        { type: 'concern' as const, content: '明天写童话故事' },
      ];
      attachSourceIds(ACCOUNT, itemsCheck, [{ id: 'B', role: 'user', content: ut }]);
      assert.equal(itemsCheck[0]!.source_msg_id, '', `P1-02(R11): 「${ut}」不得错绑 event`);
      assert.equal(itemsCheck[1]!.source_msg_id, '', `P1-02(R11): 「${ut}」不得错绑 concern`);
    }

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const prevParentScope = process.env.PARENT_CONVERSATION_SCOPE_JSON;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      const SN_R11_02 = 'BJP00399990000000105';
      const ACCT_R11_02 = `device-${SN_R11_02}`;
      deviceRegistryStore.add(SN_R11_02, 'r11-p102-coord');
      deviceRegistryStore.setAccountId(SN_R11_02, ACCT_R11_02);
      profileStore.upsertBasics(ACCT_R11_02, { nickname: '小并', gender: '女孩' });

      const tkA = `sn-${SN_R11_02}-1797307020:1`;
      const pA = conversationStore.persistTurnByKey({
        accountId: ACCT_R11_02,
        sessionId: 'rtc',
        turnKey: tkA,
        userText: '我答应明天不游泳',
        assistantText: '好呀。',
      });
      const tkB = `sn-${SN_R11_02}-1797307021:1`;
      const pB = conversationStore.persistTurnByKey({
        accountId: ACCT_R11_02,
        sessionId: 'rtc',
        turnKey: tkB,
        userText: '我答应明天不画画去游泳',
        assistantText: '游泳很棒！',
      });
      const tkC = `sn-${SN_R11_02}-1797307022:1`;
      const pC = conversationStore.persistTurnByKey({
        accountId: ACCT_R11_02,
        sessionId: 'rtc',
        turnKey: tkC,
        userText: '明天写童话故事',
        assistantText: '加油！',
      });
      const tkD = `sn-${SN_R11_02}-1797307023:1`;
      const pD = conversationStore.persistTurnByKey({
        accountId: ACCT_R11_02,
        sessionId: 'rtc',
        turnKey: tkD,
        userText: '明天写作业和读童话故事',
        assistantText: '真充实！',
      });

      let retracted19c = false;
      globalThis.fetch = (async () => {
        if (!retracted19c) {
          retracted19c = true;
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R11_02}-1797307020`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不游泳', spoken_text: '', retract_turn: true }),
            },
          );
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R11_02}-1797307022`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tkC, user_text: '明天写童话故事', spoken_text: '', retract_turn: true }),
            },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    events: ['明天不游泳', '明天写童话故事'],
                    concerns: [{ content: '明天写童话故事', due_text: '明天' }],
                    promises: [{ by: 'child', content: '明天不游泳', due_text: '明天', evidence: '我答应明天' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        ACCT_R11_02,
        [
          { role: 'user', content: '我答应明天不游泳', id: pA.userMsgId },
          { role: 'assistant', content: '好呀。', id: pA.assistantMsgId },
          { role: 'user', content: '我答应明天不画画去游泳', id: pB.userMsgId },
          { role: 'assistant', content: '游泳很棒！', id: pB.assistantMsgId },
          { role: 'user', content: '明天写童话故事', id: pC.userMsgId },
          { role: 'assistant', content: '加油！', id: pC.assistantMsgId },
          { role: 'user', content: '明天写作业和读童话故事', id: pD.userMsgId },
          { role: 'assistant', content: '真充实！', id: pD.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      const active19c = memoryItemStore.listByAccount(ACCT_R11_02).items.filter((i) => i.status === 'active');
      assert.equal(active19c.length, 0, 'P1-02(R11): 重叠动词+并列动作飞行期撤回后预期 active=0');

      // 19d. P1-07-B(R11): 真实第二连接 SQLite BEGIN IMMEDIATE 锁导致墓碑写入失败窗口内，
      // findRecentIdByText、statsByAccount、parentConversationSummary 与 readParentConversations 必须全部零泄漏！
      const SN_R11_07B = 'BJP00399990000000106';
      const ACCT_R11_07B = `device-${SN_R11_07B}`;
      const PARENT_R11 = 'acct-parent-r11';
      const PUB_ID_R11 = 'dev_abcdef0123456789';
      deviceRegistryStore.add(SN_R11_07B, 'r11-p107b-parent-isolation');
      deviceRegistryStore.setAccountId(SN_R11_07B, ACCT_R11_07B);

      const acctDb = new DatabaseSync(process.env.ACCOUNTS_DB_PATH!);
      acctDb
        .prepare("INSERT OR REPLACE INTO account (id, nickname, role, created_at) VALUES (?, '家长R11', 'parent', ?)")
        .run(PARENT_R11, Date.now());
      acctDb
        .prepare("INSERT OR REPLACE INTO account (id, nickname, role, created_at) VALUES (?, '设备R11', 'device', ?)")
        .run(ACCT_R11_07B, Date.now());
      acctDb.close();

      const devDb = new DatabaseSync(process.env.DEVICES_DB_PATH!);
      devDb.exec('CREATE TABLE IF NOT EXISTS ark_device_epoch (sn TEXT PRIMARY KEY, epoch INTEGER NOT NULL)');
      devDb
        .prepare(
          "UPDATE device_registry SET public_id = ?, parent_account_id = ?, account_id = ?, binding_version = 1, status = 'active' WHERE sn = ?",
        )
        .run(PUB_ID_R11, PARENT_R11, ACCT_R11_07B, SN_R11_07B);
      devDb.prepare('INSERT OR REPLACE INTO ark_device_epoch (sn, epoch) VALUES (?, 1)').run(SN_R11_07B);
      devDb.close();

      process.env.PARENT_CONVERSATION_SCOPE_JSON = JSON.stringify({
        public_id: PUB_ID_R11,
        sn: SN_R11_07B,
        parent_account_id: PARENT_R11,
        account_id: ACCT_R11_07B,
        binding_version: 1,
        epoch: 1,
      });

      const tkLeakTest = `sn-${SN_R11_07B}-1797307030:1`;
      // A1: 普通落库先行完成（物理写入 2 条 conversation）
      conversationStore.persistTurnByKey({
        accountId: ACCT_R11_07B,
        sessionId: 'rtc',
        turnKey: tkLeakTest,
        userText: '这句其实是吐槽原文不能进家长历史',
        assistantText: '收到',
        deferSideEffectsClaim: true,
      });
      // B1: 吐槽代次认领成功
      const genLeakTest = armFeedback(ACCT_R11_07B);
      assert.equal(conversationStore.claimFeedbackGenForTurn(ACCT_R11_07B, genLeakTest, tkLeakTest).status, 'claimed_new');
      // B2: 第二条真实 SQLite 连接持有写锁，触发真实 markTurnExcludedFeedback 失败（database is locked）
      const lockConn19 = new DatabaseSync(process.env.CONVERSATION_DB_PATH!);
      lockConn19.exec('BEGIN IMMEDIATE');
      let tombstoneFailedWithLock = false;
      try {
        conversationStore.markTurnExcludedFeedback(ACCT_R11_07B, tkLeakTest);
      } catch (err) {
        tombstoneFailedWithLock = String((err as Error)?.message ?? err).includes('locked');
      } finally {
        lockConn19.exec('ROLLBACK');
        lockConn19.close();
      }
      assert.equal(tombstoneFailedWithLock, true, '必须真实触发 SQLite database is locked');

      // 在墓碑尚未写入的窗口内，逐一核验全部 11 条读/统计/家长接口路径！
      assert.equal(
        conversationStore.findRecentIdByText(ACCT_R11_07B, 'user', '这句其实是吐槽原文不能进家长历史'),
        null,
        'P1-07-B(R11): findRecentIdByText 不得返回已认领吐槽原文 ID',
      );
      assert.equal(
        conversationStore.statsByAccount()[ACCT_R11_07B]?.count ?? 0,
        0,
        'P1-07-B(R11): statsByAccount 不得统计已认领吐槽轮',
      );
      const parentSum = parentConversationSummary(PUB_ID_R11, PARENT_R11, 'parent');
      assert.equal(parentSum.message_count, 0, 'P1-07-B(R11): parentConversationSummary 不得统计已认领吐槽轮');
      const parentPage = readParentConversations(PUB_ID_R11, PARENT_R11, 'parent', new URLSearchParams());
      assert.equal(parentPage.items.length, 0, 'P1-07-B(R11): readParentConversations 严禁泄漏已认领吐槽原文');
      assert.equal(parentPage.message_count, 0);

      // 19e. P1-07-C(R11): 同一投机请求 S 先无 turn_key 结算，再补带真实 turn_key=K 重试，绝不退化为普通对话或触发记忆抽取！
      const SN_R11_07C = 'BJP00399990000000107';
      const ACCT_R11_07C = `device-${SN_R11_07C}`;
      deviceRegistryStore.add(SN_R11_07C, 'r11-p107c-spec-upgrade');
      deviceRegistryStore.setAccountId(SN_R11_07C, ACCT_R11_07C);
      profileStore.upsertBasics(ACCT_R11_07C, { nickname: '小投', gender: '男孩' });

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response('data: {"choices":[{"delta":{"content":"收到吐槽"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        extractCalls19e += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
      }) as typeof fetch;

      let extractCalls19e = 0;
      const gen07c = armFeedback(ACCT_R11_07C);
      const specId07c = `spec-${SN_R11_07C}-1797307040-1`;
      const preflight07c = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R11_07C}-1797307040`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': specId07c },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '补键重试吐槽不能漏' }] }),
        },
      );
      assert.equal(preflight07c.headers.get('x-xiaoke-feedback-gen'), String(gen07c));
      await preflight07c.text();

      // 首次结算：仅传 spec_req_id，不传 turn_key 和 feedback_gen
      const s07c1 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R11_07C}-1797307040`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            spec_req_id: specId07c,
            user_text: '补键重试吐槽不能漏',
            assistant_text: '收到吐槽',
            history: [],
          }),
        },
      );
      assert.equal(s07c1.status, 200);
      assert.equal(((await s07c1.json()) as { reason: string }).reason, 'feedback');

      // 第二次重试：相同 spec_req_id，补带真实 turn_key=K（仍不传 feedback_gen）
      const tk07cReal = `sn-${SN_R11_07C}-1797307040:1`;
      const s07c2 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R11_07C}-1797307040`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk07cReal,
            spec_req_id: specId07c,
            user_text: '补键重试吐槽不能漏',
            assistant_text: '收到吐槽',
            history: [],
          }),
        },
      );
      assert.equal(s07c2.status, 200);
      const j07c2 = (await s07c2.json()) as { persisted: boolean; memory_excluded: boolean; reason: string };
      assert.equal(j07c2.persisted, false, 'P1-07-C(R11): 补带真实 turn_key 重试严禁按普通对话落库');
      assert.equal(j07c2.memory_excluded, true);
      assert.equal(j07c2.reason, 'feedback');
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(feedbackStore.list(ACCT_R11_07C).length, 1, 'P1-07-C(R11): 反馈记录保持幂等 1 条');
      assert.equal(conversationStore.list({ accountId: ACCT_R11_07C, limit: 20 }).length, 0);
      assert.equal(extractCalls19e, 0, 'P1-07-C(R11): 严禁触发记忆抽取');
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
      if (prevParentScope === undefined) delete process.env.PARENT_CONVERSATION_SCOPE_JSON;
      else process.env.PARENT_CONVERSATION_SCOPE_JSON = prevParentScope;
    }
  }

  // 20. Round-12 终审回归套件（P1-07-C 单向认领防降级、P1-01-A 方向谓词去公园/去打球/去学校、P1-01-B 二维时间包含/互斥与指代宾语、P1-02 游记名词掩码与跨谓词防借宾语）
  {
    const {
      assistantPromiseSupportedBySpoken,
      memoryItemStore,
      userPromiseSupportedByText,
    } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { armFeedback } = await import('../src/feedback-arm.js');
    const { profileStore } = await import('../src/profile-store.js');
    const { parentConversationSummary, readParentConversations } = await import('../src/parent-conversations.js');
    const { DatabaseSync } = await import('node:sqlite');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const prevParentScope = process.env.PARENT_CONVERSATION_SCOPE_JSON;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 20a. P1-07-C(R12): 已升级到真实 turn_key=K 的认领键绝不可被迟到的无键重试（仅 spec_req_id=S）降级，不同真实键 K2 也绝不可覆盖 K！
      const SN_R12_07C = 'BJP00399990000000108';
      const ACCT_R12_07C = `device-${SN_R12_07C}`;
      const PARENT_R12 = 'acct-parent-r12';
      const PUB_ID_R12 = 'dev_fedcba9876543210';
      deviceRegistryStore.add(SN_R12_07C, 'r12-p107c-no-downgrade');
      deviceRegistryStore.setAccountId(SN_R12_07C, ACCT_R12_07C);

      const acctDb = new DatabaseSync(process.env.ACCOUNTS_DB_PATH!);
      acctDb
        .prepare("INSERT OR REPLACE INTO account (id, nickname, role, created_at) VALUES (?, '家长R12', 'parent', ?)")
        .run(PARENT_R12, Date.now());
      acctDb
        .prepare("INSERT OR REPLACE INTO account (id, nickname, role, created_at) VALUES (?, '设备R12', 'device', ?)")
        .run(ACCT_R12_07C, Date.now());
      acctDb.close();

      const devDb = new DatabaseSync(process.env.DEVICES_DB_PATH!);
      devDb.exec('CREATE TABLE IF NOT EXISTS ark_device_epoch (sn TEXT PRIMARY KEY, epoch INTEGER NOT NULL)');
      devDb
        .prepare(
          "UPDATE device_registry SET public_id = ?, parent_account_id = ?, account_id = ?, binding_version = 1, status = 'active' WHERE sn = ?",
        )
        .run(PUB_ID_R12, PARENT_R12, ACCT_R12_07C, SN_R12_07C);
      devDb.prepare('INSERT OR REPLACE INTO ark_device_epoch (sn, epoch) VALUES (?, 1)').run(SN_R12_07C);
      devDb.close();

      process.env.PARENT_CONVERSATION_SCOPE_JSON = JSON.stringify({
        public_id: PUB_ID_R12,
        sn: SN_R12_07C,
        parent_account_id: PARENT_R12,
        account_id: ACCT_R12_07C,
        binding_version: 1,
        epoch: 1,
      });

      const tkRealK = `sn-${SN_R12_07C}-1797308001:1`;
      const specIdS = `spec-${SN_R12_07C}-1797308001-1`;
      // Step 1: 普通轮 K 先落库 2 条消息，deferSideEffectsClaim: true
      const pRealK = conversationStore.persistTurnByKey({
        accountId: ACCT_R12_07C,
        sessionId: 'rtc',
        turnKey: tkRealK,
        userText: '迟到无键重试严禁降级泄漏的吐槽原文',
        assistantText: '收到吐槽',
        deferSideEffectsClaim: true,
      });
      assert.ok(pRealK.userMsgId);

      // Step 2: 仅携带 spec_req_id=S 和有效反馈代次结算 -> 200
      const genR12 = armFeedback(ACCT_R12_07C);
      const step2Res = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R12_07C}-1797308001`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            spec_req_id: specIdS,
            feedback_gen: genR12,
            user_text: '迟到无键重试严禁降级泄漏的吐槽原文',
            assistant_text: '收到吐槽',
            history: [],
          }),
        },
      );
      assert.equal(step2Res.status, 200);

      // Step 3: 携带 {turn_key: K, spec_req_id: S} 重试；在认领升级事务提交后、markTurnExcludedFeedback 写排除状态前，由第二连接加真实 BEGIN IMMEDIATE 写锁使其返 500
      const origMarkExcluded = conversationStore.markTurnExcludedFeedback.bind(conversationStore);
      const lockConn20 = new DatabaseSync(process.env.CONVERSATION_DB_PATH!);
      conversationStore.markTurnExcludedFeedback = ((acctId: string, tk: string) => {
        lockConn20.exec('BEGIN IMMEDIATE');
        try {
          return origMarkExcluded(acctId, tk);
        } finally {
          lockConn20.exec('ROLLBACK');
        }
      }) as typeof conversationStore.markTurnExcludedFeedback;
      let step3Res: Response;
      try {
        step3Res = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R12_07C}-1797308001`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tkRealK,
              spec_req_id: specIdS,
              user_text: '迟到无键重试严禁降级泄漏的吐槽原文',
              assistant_text: '收到吐槽',
              history: [],
            }),
          },
        );
      } finally {
        conversationStore.markTurnExcludedFeedback = origMarkExcluded;
      }
      assert.equal(step3Res.status, 500, 'Step 3 在真实 SQLite 锁下应返回 500');

      const checkClaimAfter3 = lockConn20
        .prepare('SELECT claimed_turn_key, claimed_key_is_real FROM feedback_arm_ledger WHERE gen = ?')
        .get(genR12) as { claimed_turn_key: string; claimed_key_is_real: number };
      assert.equal(checkClaimAfter3.claimed_turn_key, tkRealK, 'Step 3 后 claimed_turn_key 已升级为真实 K');
      assert.equal(checkClaimAfter3.claimed_key_is_real, 1);

      // Step 4: 释放锁后，迟到的无 turn_key 请求再次仅携带 spec_req_id=S 重试 -> 必须保持 claimed_turn_key=K 并补完排除墓碑！
      const step4Res = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R12_07C}-1797308001`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            spec_req_id: specIdS,
            user_text: '迟到无键重试严禁降级泄漏的吐槽原文',
            assistant_text: '收到吐槽',
            history: [],
          }),
        },
      );
      assert.equal(step4Res.status, 200);
      assert.equal(((await step4Res.json()) as { memory_excluded: boolean }).memory_excluded, true);

      const checkClaimAfter4 = lockConn20
        .prepare('SELECT claimed_turn_key, claimed_key_is_real FROM feedback_arm_ledger WHERE gen = ?')
        .get(genR12) as { claimed_turn_key: string; claimed_key_is_real: number };
      lockConn20.close();
      assert.equal(checkClaimAfter4.claimed_turn_key, tkRealK, 'P1-07-C(R12): Step 4 无键重试严禁将真实 K 降级为 spec:S');
      assert.equal(checkClaimAfter4.claimed_key_is_real, 1);
      assert.equal(readParentConversations(PUB_ID_R12, PARENT_R12, 'parent', new URLSearchParams()).items.length, 0);
      assert.equal(parentConversationSummary(PUB_ID_R12, PARENT_R12, 'parent').message_count, 0);
      assert.equal(conversationStore.statsByAccount()[ACCT_R12_07C]?.count ?? 0, 0);
      assert.equal(conversationStore.buildVerifiedMemoryWindow(ACCT_R12_07C, 60).length, 0);
      assert.equal(conversationStore.getById(pRealK.userMsgId!), null);
      assert.equal(conversationStore.claimTurnSideEffects(ACCT_R12_07C, tkRealK), false);

      // 不同真实键 K2 即使误带相同 spec_req_id=S 也绝不可覆盖 K 或冒领反馈代次
      const tkOtherK2 = `sn-${SN_R12_07C}-1797308002:1`;
      assert.equal(
        conversationStore.claimFeedbackGenForTurn(ACCT_R12_07C, genR12, tkOtherK2, specIdS, true).status,
        'other_turn',
        'P1-07-C(R12): 不同真实 turn_key K2 严禁覆盖已有真实 K',
      );

      // 20b. P1-01-A(R12): 方向谓词「明天不画画去公园 / 去打球 / 去学校」均必须拒绝错误否定承诺，且实播截断后精确撤回
      for (const [utterance, wrongNegPromise] of [
        ['明天不画画去游泳', '明天不游泳'],
        ['明天不画画去公园', '明天不去公园'],
        ['明天不画画去打球', '明天不去打球'],
        ['明天不画画去学校', '明天不去学校'],
      ] as const) {
        assert.equal(
          userPromiseSupportedByText(wrongNegPromise, '明天', '明天', utterance),
          false,
          `P1-01-A(R12): 「${utterance}」绝不得支撑错误否定承诺「${wrongNegPromise}」`,
        );
        assert.equal(
          assistantPromiseSupportedBySpoken(wrongNegPromise, '我答应你明天', '明天', `我答应你${utterance}。`),
          false,
          `P1-01-A(R12): 小可「我答应你${utterance}。」绝不得支撑「${wrongNegPromise}」`,
        );
      }

      const tkParkTrunc = 'sn-BJP00326070804800006-1797308010:1';
      const pParkTrunc = conversationStore.persistTurnByKey({
        accountId: ACCOUNT,
        sessionId: 'rtc',
        turnKey: tkParkTrunc,
        userText: '明天去哪玩',
        assistantText: '我答应你明天不画画去公园。记得带水。',
      });
      memoryItemStore.addItems(ACCOUNT, [
        {
          type: 'promise',
          content: '明天不去公园',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '我答应你明天',
          source_msg_id: pParkTrunc.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      const parkTruncRes = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN}-1797308010`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkParkTrunc,
            user_text: '明天去哪玩',
            spoken_text: '我答应你明天不画画去公园。',
            generated_text: '我答应你明天不画画去公园。记得带水。',
          }),
        },
      );
      assert.equal(parkTruncRes.status, 200);
      assert.equal(
        ((await parkTruncRes.json()) as { retractedMemory: number }).retractedMemory,
        1,
        'P1-01-A(R12): 实播「我答应你明天不画画去公园。」必须撤回伪负向承诺「明天不去公园」',
      );

      // 20c. P1-01-B(R12): 二维时间范围（日期轴+时段轴包含/互斥）与指代宾语改口（「不讲这个了」）双向零误差
      const p101bCases: Array<{
        id: string;
        promiseContent: string;
        quote: string;
        dueText: string;
        spoken: string;
        expectedRetracted: number;
      }> = [
        {
          id: '1',
          promiseContent: '明天不唱歌',
          quote: '我答应你明天不唱歌',
          dueText: '明天',
          spoken: '我答应你明天不唱歌。后天再唱歌。',
          expectedRetracted: 0,
        },
        {
          id: '2',
          promiseContent: '明天不唱歌',
          quote: '我答应你明天不唱歌',
          dueText: '明天',
          spoken: '我答应你明天不唱歌。不对，明晚还是唱一首吧。',
          expectedRetracted: 1,
        },
        {
          id: '3',
          promiseContent: '明天晚上不唱歌',
          quote: '我答应你明天晚上不唱歌',
          dueText: '明天晚上',
          spoken: '我答应你明天晚上不唱歌。后天晚上再唱歌。',
          expectedRetracted: 0,
        },
        {
          id: '4',
          promiseContent: '明天讲故事',
          quote: '我答应你明天讲故事',
          dueText: '明天',
          spoken: '我答应你明天讲故事。不对，明天不讲这个了。',
          expectedRetracted: 1,
        },
        {
          id: '5',
          promiseContent: '明早不唱歌',
          quote: '我答应你明早不唱歌',
          dueText: '明早',
          spoken: '我答应你明早不唱歌。明晚再唱歌。',
          expectedRetracted: 0,
        },
        {
          id: '6',
          promiseContent: '明天不去公园',
          quote: '我答应你明天不去公园',
          dueText: '明天',
          spoken: '我答应你明天不去公园。不对，明天还是去吧。',
          expectedRetracted: 1,
        },
      ];
      for (const tc of p101bCases) {
        const snTc = `BJP0039999000000012${tc.id}`;
        const acctTc = `device-${snTc}`;
        deviceRegistryStore.add(snTc, `r12-p101b-${tc.id}`);
        deviceRegistryStore.setAccountId(snTc, acctTc);
        const tk = `sn-${snTc}-179730802${tc.id}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const persisted = conversationStore.persistTurnByKey({
          accountId: acctTc,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '我们约定好吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acctTc, [
          {
            type: 'promise',
            content: tc.promiseContent,
            subject: 'xiaoke',
            due_text: tc.dueText,
            source_role: 'assistant',
            source_quote: tc.quote,
            source_msg_id: persisted.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        assert.equal(
          memoryItemStore.listActivePromises(acctTc).length,
          1,
          `P1-01-B(R12) case#${tc.id} 初始承诺必须成功落库 new=1`,
        );
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${snTc}-179730802${tc.id}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '我们约定好吗',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        const jr = (await res.json()) as { retractedMemory: number };
        assert.equal(
          jr.retractedMemory,
          tc.expectedRetracted,
          `P1-01-B(R12) case#${tc.id} 「${tc.spoken}」预期撤回=${tc.expectedRetracted} 实际=${jr.retractedMemory}`,
        );
      }

      // 20d. P1-02(R12): 「明天写作业和阅读游记」绝不得错绑「明天写游记」，且 4 轮飞行期撤回后 active=0
      const probeItems: Array<{ type: 'event' | 'concern'; content: string; session_id: string; source_role: 'user'; source_msg_id?: string }> = [
        { type: 'event', content: '明天写游记', session_id: 'rtc', source_role: 'user' },
        { type: 'concern', content: '明天写游记', session_id: 'rtc', source_role: 'user' },
      ];
      attachSourceIds(ACCOUNT, probeItems, [{ id: 'B', role: 'user', content: '明天写作业和阅读游记' }]);
      assert.equal(probeItems[0]!.source_msg_id || '', '', 'P1-02(R12): event「明天写游记」严禁错绑到「明天写作业和阅读游记」');
      assert.equal(probeItems[1]!.source_msg_id || '', '', 'P1-02(R12): concern「明天写游记」严禁错绑到「明天写作业和阅读游记」');

      const SN_R12_02 = 'BJP00399990000000109';
      const ACCT_R12_02 = `device-${SN_R12_02}`;
      deviceRegistryStore.add(SN_R12_02, 'r12-p102-travelogue-flight');
      deviceRegistryStore.setAccountId(SN_R12_02, ACCT_R12_02);
      profileStore.upsertBasics(ACCT_R12_02, { nickname: '小游', gender: '女孩' });

      const tkA = `sn-${SN_R12_02}-1797308031:1`;
      const tkB = `sn-${SN_R12_02}-1797308032:1`;
      const tkC = `sn-${SN_R12_02}-1797308033:1`;
      const tkD = `sn-${SN_R12_02}-1797308034:1`;
      const pA = conversationStore.persistTurnByKey({ accountId: ACCT_R12_02, sessionId: 'rtc', turnKey: tkA, userText: '我答应明天不去公园', assistantText: '好呀！' });
      const pB = conversationStore.persistTurnByKey({ accountId: ACCT_R12_02, sessionId: 'rtc', turnKey: tkB, userText: '我答应明天不画画去公园', assistantText: '去公园玩吧！' });
      const pC = conversationStore.persistTurnByKey({ accountId: ACCT_R12_02, sessionId: 'rtc', turnKey: tkC, userText: '明天写游记', assistantText: '加油写！' });
      const pD = conversationStore.persistTurnByKey({ accountId: ACCT_R12_02, sessionId: 'rtc', turnKey: tkD, userText: '明天写作业和阅读游记', assistantText: '安排真棒！' });

      let flightDone20d = false;
      globalThis.fetch = (async () => {
        if (!flightDone20d) {
          flightDone20d = true;
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R12_02}-1797308031`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不去公园', spoken_text: '', retract_turn: true }),
            },
          );
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R12_02}-1797308033`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tkC, user_text: '明天写游记', spoken_text: '', retract_turn: true }),
            },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    events: ['明天不去公园', '明天写游记'],
                    concerns: [{ content: '明天写游记', due_text: '明天' }],
                    promises: [{ by: 'child', content: '明天不去公园', due_text: '明天', evidence: '我答应明天' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        ACCT_R12_02,
        [
          { role: 'user', content: '我答应明天不去公园', id: pA.userMsgId },
          { role: 'assistant', content: '好呀！', id: pA.assistantMsgId },
          { role: 'user', content: '我答应明天不画画去公园', id: pB.userMsgId },
          { role: 'assistant', content: '去公园玩吧！', id: pB.assistantMsgId },
          { role: 'user', content: '明天写游记', id: pC.userMsgId },
          { role: 'assistant', content: '加油写！', id: pC.assistantMsgId },
          { role: 'user', content: '明天写作业和阅读游记', id: pD.userMsgId },
          { role: 'assistant', content: '安排真棒！', id: pD.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );

      const active20d = memoryItemStore.listByAccount(ACCT_R12_02).items.filter((i) => i.status === 'active');
      assert.equal(active20d.length, 0, 'P1-02 + P1-01-A(R12): 4 轮飞行期撤回后预期 active=0');
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
      if (prevParentScope === undefined) delete process.env.PARENT_CONVERSATION_SCOPE_JSON;
      else process.env.PARENT_CONVERSATION_SCOPE_JSON = prevParentScope;
    }
  }

  // 21. Round-13 终审回归套件（P1-07-C 合成键物理命名空间隔离+旧库迁移、P1-01-A 连续方向谓词「不去学校去公园」、P1-01-B「还是要去」+跨逗号时间继承、P1-02「看漫画 vs 画画」掩码动作匹配）
  {
    const {
      assistantPromiseSupportedBySpoken,
      memoryItemStore,
      userPromiseSupportedByText,
    } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { armFeedback } = await import('../src/feedback-arm.js');
    const { profileStore } = await import('../src/profile-store.js');
    const { execFileSync } = await import('node:child_process');
    const { join } = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 21a-1. P1-07-C(R13): 合法真实键 "spec:S" 与合成键物理正交（\t 命名空间 + claimed_key_is_real=1），4 步并发绝不碰撞！
      const SN_R13_07C = 'BJP00399990000000130';
      const ACCT_R13_07C = `device-${SN_R13_07C}`;
      deviceRegistryStore.add(SN_R13_07C, 'r13-p107c-namespace');
      deviceRegistryStore.setAccountId(SN_R13_07C, ACCT_R13_07C);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 })) as typeof fetch;

      // Step 1: 普通轮使用合法真实键 "spec:S" 落库普通对话
      const pOrdSpec = conversationStore.persistTurnByKey({
        accountId: ACCT_R13_07C,
        sessionId: 'rtc',
        turnKey: 'spec:S',
        userText: '我是普通合法对话轮',
        assistantText: '你好呀小朋友',
      });
      assert.ok(pOrdSpec.userMsgId);

      // Step 2: 激活反馈代次 G，提交 {spec_req_id:"S", feedback_gen:G}（不带真实 turn_key）
      const genR13 = armFeedback(ACCT_R13_07C);
      const r13Step2 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R13_07C}-1797309001`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            spec_req_id: 'S',
            feedback_gen: genR13,
            user_text: '反馈测试',
            assistant_text: '收到',
            history: [],
          }),
        },
      );
      assert.equal(r13Step2.status, 200);

      // Step 3: 普通轮重试，提交 {turn_key:"spec:S", spec_req_id:"T", feedback_gen:0}
      const r13Step3 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R13_07C}-1797309002`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: 'spec:S',
            spec_req_id: 'T',
            feedback_gen: 0,
            user_text: '我是普通合法对话轮',
            assistant_text: '你好呀小朋友',
            history: [],
          }),
        },
      );
      assert.equal(r13Step3.status, 200);
      const jStep3 = (await r13Step3.json()) as { memory_excluded: boolean };
      assert.equal(jStep3.memory_excluded, false, 'P1-07-C(R13): 普通轮真实键 spec:S 绝不得被合成键碰撞排除');

      // Step 4: 原反馈轮补交 {turn_key:K, spec_req_id:"S", feedback_gen:G}
      const tkRealFbK = `sn-${SN_R13_07C}-1797309001:1`;
      conversationStore.persistTurnByKey({
        accountId: ACCT_R13_07C,
        sessionId: 'rtc',
        turnKey: tkRealFbK,
        userText: '反馈测试',
        assistantText: '收到',
        deferSideEffectsClaim: true,
      });
      const r13Step4 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R13_07C}-1797309001`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkRealFbK,
            spec_req_id: 'S',
            feedback_gen: genR13,
            user_text: '反馈测试',
            assistant_text: '收到',
            history: [],
          }),
        },
      );
      assert.equal(r13Step4.status, 200);
      const jStep4 = (await r13Step4.json()) as { memory_excluded: boolean; reason?: string };
      assert.equal(jStep4.memory_excluded, true, 'P1-07-C(R13): 第四步真实反馈轮 K 必须升级并排除');
      assert.equal(jStep4.reason, 'feedback');
      assert.equal(conversationStore.isTurnExcludedFeedback(ACCT_R13_07C, 'spec:S'), false);
      assert.equal(conversationStore.isTurnExcludedFeedback(ACCT_R13_07C, tkRealFbK), true);
      const winR13 = conversationStore.buildVerifiedMemoryWindow(ACCT_R13_07C, 60);
      assert.equal(winR13.length, 2);
      assert.equal(winR13.some((m) => m.content.includes('反馈测试') || m.content === '收到'), false);

      // 21a-2. P1-07-C(R13): 旧库迁移（无 claimed_key_is_real 列、含合法真实键 chat:K1 + spec_req_id='S'）绝不可被回填为 0 后被 K2 覆盖！
      const legacyConvDbPath = join(tmp, 'legacy-migration-conv.db');
      const legacyDb = new DatabaseSync(legacyConvDbPath);
      legacyDb.exec(`
        CREATE TABLE conversation (
          id TEXT PRIMARY KEY,
          account_id TEXT,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          text TEXT NOT NULL,
          ts INTEGER NOT NULL,
          tokens INTEGER NOT NULL DEFAULT 0,
          memory_excluded INTEGER NOT NULL DEFAULT 0,
          turn_key TEXT
        );
        CREATE TABLE feedback_arm_ledger (
          gen INTEGER PRIMARY KEY,
          account_id TEXT NOT NULL,
          armed_at INTEGER NOT NULL,
          expire_at INTEGER NOT NULL,
          consumed_at INTEGER,
          claimed_turn_key TEXT,
          spec_req_id TEXT,
          feedback_recorded INTEGER NOT NULL DEFAULT 1
        );
      `);
      legacyDb
        .prepare("INSERT INTO conversation (id, account_id, session_id, role, text, ts, turn_key) VALUES ('m-k1', 'acct-leg', 'rtc', 'user', '旧库吐槽K1不能漏', 1000, 'chat:K1')")
        .run();
      legacyDb
        .prepare("INSERT INTO feedback_arm_ledger (gen, account_id, armed_at, expire_at, consumed_at, claimed_turn_key, spec_req_id, feedback_recorded) VALUES (1, 'acct-leg', 1000, 9999999999999, 1001, 'chat:K1', 'S', 1)")
        .run();
      legacyDb.close();

      const migScript = `
        const { conversationStore } = await import('./src/conversation-store.js');
        const res = conversationStore.claimFeedbackGenForTurn('acct-leg', 1, 'K2', 'S', true);
        const visible = conversationStore.getById('m-k1');
        process.stdout.write(JSON.stringify({ status: res.status, visible }));
      `;
      const migRaw = execFileSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', migScript], {
        cwd: process.cwd(),
        env: { ...process.env, CONVERSATION_DB_PATH: legacyConvDbPath },
        encoding: 'utf8',
      });
      const migRes = JSON.parse(migRaw.trim().split('\n').pop()!) as { status: string; visible: unknown };
      assert.equal(migRes.status, 'other_turn', 'P1-07-C(R13): 旧库迁移后真实键 chat:K1 严禁被 K2 覆盖');
      assert.equal(migRes.visible, null, 'P1-07-C(R13): 原 chat:K1 吐槽消息必须保持不可读');

      // 21b. P1-01-A(R13): 连续方向谓词「明天不去学校去公园」必须切分为否定+正向两段，同时否定目的连动「明天不去公园滑冰」不误拆正向「滑冰」
      assert.equal(
        userPromiseSupportedByText('明天不去公园', '明天', '明天', '明天不去学校去公园'),
        false,
        'P1-01-A(R13): 「明天不去学校去公园」绝不得支撑「明天不去公园」',
      );
      assert.equal(
        userPromiseSupportedByText('明天滑冰', '明天', '明天', '明天不去公园滑冰'),
        false,
        'P1-01-A(R13): 否定目的连动「明天不去公园滑冰」绝不得伪造正向「明天滑冰」',
      );
      const sn21b = 'BJP00399990000000131';
      const acct21b = `device-${sn21b}`;
      deviceRegistryStore.add(sn21b, 'r13-p101a-chained-dir');
      deviceRegistryStore.setAccountId(sn21b, acct21b);
      const tk21b = `sn-${sn21b}-1797309010:1`;
      const p21b = conversationStore.persistTurnByKey({
        accountId: acct21b,
        sessionId: 'rtc',
        turnKey: tk21b,
        userText: '明天去哪',
        assistantText: '我答应你明天不去学校去公园。记得早起。',
      });
      memoryItemStore.addItems(acct21b, [
        {
          type: 'promise',
          content: '明天不去公园',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '我答应你明天',
          source_msg_id: p21b.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      const res21b = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn21b}-1797309010`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk21b,
            user_text: '明天去哪',
            spoken_text: '我答应你明天不去学校去公园。',
            generated_text: '我答应你明天不去学校去公园。记得早起。',
          }),
        },
      );
      assert.equal(res21b.status, 200);
      assert.equal(((await res21b.json()) as { retractedMemory: number }).retractedMemory, 1);

      // 21c. P1-01-B(R13): 「明天还是要去」改口撤回=1，「后天晚上，我再唱歌」跨逗号时间继承撤回=0
      for (const tc of [
        {
          id: '1',
          promiseContent: '明天不去公园',
          quote: '我答应你明天不去公园',
          dueText: '明天',
          spoken: '我答应你明天不去公园。不对，明天还是要去。',
          expectedRetracted: 1,
        },
        {
          id: '2',
          promiseContent: '明天晚上不唱歌',
          quote: '我答应你明天晚上不唱歌',
          dueText: '明天晚上',
          spoken: '我答应你明天晚上不唱歌。后天晚上，我再唱歌。',
          expectedRetracted: 0,
        },
        {
          id: '3',
          promiseContent: '明天晚上不唱歌',
          quote: '我答应你明天晚上不唱歌',
          dueText: '明天晚上',
          spoken: '我答应你明天晚上不唱歌。后天，晚上我再唱歌。',
          expectedRetracted: 0,
        },
      ]) {
        const snTc = `BJP0039999000000132${tc.id}`;
        const acctTc = `device-${snTc}`;
        deviceRegistryStore.add(snTc, `r13-p101b-${tc.id}`);
        deviceRegistryStore.setAccountId(snTc, acctTc);
        const tk = `sn-${snTc}-179730902${tc.id}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const persisted = conversationStore.persistTurnByKey({
          accountId: acctTc,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '说好啦',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acctTc, [
          {
            type: 'promise',
            content: tc.promiseContent,
            subject: 'xiaoke',
            due_text: tc.dueText,
            source_role: 'assistant',
            source_quote: tc.quote,
            source_msg_id: persisted.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const r = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${snTc}-179730902${tc.id}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '说好啦',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(r.status, 200);
        assert.equal(
          ((await r.json()) as { retractedMemory: number }).retractedMemory,
          tc.expectedRetracted,
          `P1-01-B(R13) case#${tc.id} 「${tc.spoken}」预期撤回=${tc.expectedRetracted}`,
        );
      }

      // 21d. P1-02(R13): 「明天看漫画」绝不得凭名词「漫画」中的「画」错绑「明天画画」，且四轮飞行期撤回后 active === 0
      const comicProbe: Array<{ type: 'event'; content: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
        { type: 'event', content: '明天画画', source_role: 'user', session_id: 'rtc' },
      ];
      attachSourceIds(ACCOUNT, comicProbe, [{ id: 'B', role: 'user', content: '明天看漫画' }]);
      assert.equal(comicProbe[0]!.source_msg_id || '', '', 'P1-02(R13): 「明天画画」严禁错绑到「明天看漫画」');

      const SN_R13_02 = 'BJP00399990000000135';
      const ACCT_R13_02 = `device-${SN_R13_02}`;
      deviceRegistryStore.add(SN_R13_02, 'r13-p102-comic-flight');
      deviceRegistryStore.setAccountId(SN_R13_02, ACCT_R13_02);
      profileStore.upsertBasics(ACCT_R13_02, { nickname: '小漫', gender: '男孩' });

      const tkFA = `sn-${SN_R13_02}-1797309031:1`;
      const tkFB = `sn-${SN_R13_02}-1797309032:1`;
      const tkFC = `sn-${SN_R13_02}-1797309033:1`;
      const tkFD = `sn-${SN_R13_02}-1797309034:1`;
      const pFA = conversationStore.persistTurnByKey({ accountId: ACCT_R13_02, sessionId: 'rtc', turnKey: tkFA, userText: '我答应明天不去公园', assistantText: '收到！' });
      const pFB = conversationStore.persistTurnByKey({ accountId: ACCT_R13_02, sessionId: 'rtc', turnKey: tkFB, userText: '我答应明天不去学校去公园', assistantText: '去公园玩！' });
      const pFC = conversationStore.persistTurnByKey({ accountId: ACCT_R13_02, sessionId: 'rtc', turnKey: tkFC, userText: '明天画画', assistantText: '画什么呢！' });
      const pFD = conversationStore.persistTurnByKey({ accountId: ACCT_R13_02, sessionId: 'rtc', turnKey: tkFD, userText: '明天看漫画', assistantText: '漫画真有趣！' });

      let flightDone21d = false;
      globalThis.fetch = (async () => {
        if (!flightDone21d) {
          flightDone21d = true;
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R13_02}-1797309031`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tkFA, user_text: '我答应明天不去公园', spoken_text: '', retract_turn: true }),
            },
          );
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${SN_R13_02}-1797309033`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tkFC, user_text: '明天画画', spoken_text: '', retract_turn: true }),
            },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    events: ['明天不去公园', '明天画画'],
                    concerns: [{ content: '明天画画', due_text: '明天' }],
                    promises: [{ by: 'child', content: '明天不去公园', due_text: '明天', evidence: '我答应明天' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        ACCT_R13_02,
        [
          { role: 'user', content: '我答应明天不去公园', id: pFA.userMsgId },
          { role: 'assistant', content: '收到！', id: pFA.assistantMsgId },
          { role: 'user', content: '我答应明天不去学校去公园', id: pFB.userMsgId },
          { role: 'assistant', content: '去公园玩！', id: pFB.assistantMsgId },
          { role: 'user', content: '明天画画', id: pFC.userMsgId },
          { role: 'assistant', content: '画什么呢！', id: pFC.assistantMsgId },
          { role: 'user', content: '明天看漫画', id: pFD.userMsgId },
          { role: 'assistant', content: '漫画真有趣！', id: pFD.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );

      const active21d = memoryItemStore.listByAccount(ACCT_R13_02).items.filter((i) => i.status === 'active');
      assert.equal(active21d.length, 0, 'P1-02 + P1-01-A(R13): 四轮飞行期撤回后预期 active === 0');
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 22. Round-14 终审回归套件（P1-07-C 迁移崩溃自愈、P1-01-A「不去公园学滑冰」、P1-01-B「还是要去公园玩」、P1-02「买一幅画 / 后天，画画 / 不去学校学画画」）
  {
    const {
      assistantPromiseSupportedBySpoken,
      memoryItemStore,
      userPromiseSupportedByText,
    } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');
    const { execFileSync } = await import('node:child_process');
    const { join } = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 22a. P1-07-C(R14): 模拟旧库在 ALTER TABLE ADD COLUMN claimed_key_is_real DEFAULT 0 成功后、UPDATE 回填前进程崩溃退出，
      // 重启后必须自动修复 claimed_key_is_real=1 且运行时 instr(claimed_turn_key, char(9))=0 双重保护，绝不允许 K2 覆盖 chat:K1 或泄漏 m-k1！
      const crashedConvDbPath = join(tmp, 'crashed-migration-conv.db');
      const crashedDb = new DatabaseSync(crashedConvDbPath);
      crashedDb.exec(`
        CREATE TABLE conversation (
          id TEXT PRIMARY KEY,
          account_id TEXT,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          text TEXT NOT NULL,
          ts INTEGER NOT NULL,
          tokens INTEGER NOT NULL DEFAULT 0,
          memory_excluded INTEGER NOT NULL DEFAULT 0,
          turn_key TEXT
        );
        CREATE TABLE feedback_arm_ledger (
          gen INTEGER PRIMARY KEY,
          account_id TEXT NOT NULL,
          armed_at INTEGER NOT NULL,
          expire_at INTEGER NOT NULL,
          consumed_at INTEGER,
          claimed_turn_key TEXT,
          spec_req_id TEXT,
          feedback_recorded INTEGER NOT NULL DEFAULT 1
        );
      `);
      crashedDb
        .prepare("INSERT INTO conversation (id, account_id, session_id, role, text, ts, turn_key) VALUES ('m-k1', 'acct-leg', 'rtc', 'user', '崩溃迁移吐槽K1不能漏', 1000, 'chat:K1')")
        .run();
      crashedDb
        .prepare("INSERT INTO feedback_arm_ledger (gen, account_id, armed_at, expire_at, consumed_at, claimed_turn_key, spec_req_id, feedback_recorded) VALUES (1, 'acct-leg', 1000, 9999999999999, 1001, 'chat:K1', 'S', 1)")
        .run();
      // 精确模拟 ALTER TABLE DEFAULT 0 已提交、回填 UPDATE 未执行即崩溃的半迁移状态：
      crashedDb.exec('ALTER TABLE feedback_arm_ledger ADD COLUMN claimed_key_is_real INTEGER NOT NULL DEFAULT 0');
      crashedDb.close();

      const recoveryScript = `
        const { DatabaseSync } = await import('node:sqlite');
        const { conversationStore } = await import('./src/conversation-store.js');
        const res = conversationStore.claimFeedbackGenForTurn('acct-leg', 1, 'K2', 'S', true);
        const visible = conversationStore.getById('m-k1');
        const db = new DatabaseSync(process.env.CONVERSATION_DB_PATH);
        const row = db.prepare('SELECT claimed_turn_key, claimed_key_is_real FROM feedback_arm_ledger WHERE gen = 1').get();
        db.close();
        process.stdout.write(JSON.stringify({ status: res.status, visible, row }));
      `;
      const recRaw = execFileSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', recoveryScript], {
        cwd: process.cwd(),
        env: { ...process.env, CONVERSATION_DB_PATH: crashedConvDbPath },
        encoding: 'utf8',
      });
      const recRes = JSON.parse(recRaw.trim().split('\n').pop()!) as {
        status: string;
        visible: unknown;
        row: { claimed_turn_key: string; claimed_key_is_real: number };
      };
      assert.equal(recRes.status, 'other_turn', 'P1-07-C(R14): 迁移中断重启后 K2 绝不可覆盖 chat:K1');
      assert.equal(recRes.visible, null, 'P1-07-C(R14): 旧反馈原文 m-k1 必须保持不可读');
      assert.equal(recRes.row.claimed_turn_key, 'chat:K1');
      assert.equal(recRes.row.claimed_key_is_real, 1);

      // 22b. P1-01-A(R14): 否定目的连动「明天不去公园学滑冰」严禁拆出虚假肯定「滑冰」，且实播截断后精确撤回
      assert.equal(
        userPromiseSupportedByText('明天滑冰', '明天', '明天', '明天不去公园学滑冰'),
        false,
        'P1-01-A(R14): 「明天不去公园学滑冰」绝不得支撑正向「明天滑冰」',
      );
      assert.equal(
        assistantPromiseSupportedBySpoken('明天滑冰', '我答应你明天', '明天', '我答应你明天不去公园学滑冰。'),
        false,
      );
      const sn22b = 'BJP00399990000000140';
      const acct22b = `device-${sn22b}`;
      deviceRegistryStore.add(sn22b, 'r14-p101a-learn-skate');
      deviceRegistryStore.setAccountId(sn22b, acct22b);
      const tk22b = `sn-${sn22b}-1797310010:1`;
      const p22b = conversationStore.persistTurnByKey({
        accountId: acct22b,
        sessionId: 'rtc',
        turnKey: tk22b,
        userText: '明天滑冰吗',
        assistantText: '我答应你明天不去公园学滑冰。在家休息吧。',
      });
      memoryItemStore.addItems(acct22b, [
        {
          type: 'promise',
          content: '明天滑冰',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '我答应你明天',
          source_msg_id: p22b.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      const res22b = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn22b}-1797310010`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk22b,
            user_text: '明天滑冰吗',
            spoken_text: '我答应你明天不去公园学滑冰。',
            generated_text: '我答应你明天不去公园学滑冰。在家休息吧。',
          }),
        },
      );
      assert.equal(res22b.status, 200);
      assert.equal(((await res22b.json()) as { retractedMemory: number }).retractedMemory, 1);

      // 22c. P1-01-B(R14): 「我答应你明天不去公园。不对，明天还是要去公园玩。」撤回=1，「我答应你明天不去公园。明天去画画。」不误撤回=0
      for (const tc of [
        {
          id: '1',
          promiseContent: '明天不去公园',
          quote: '我答应你明天不去公园',
          dueText: '明天',
          spoken: '我答应你明天不去公园。不对，明天还是要去公园玩。',
          expectedRetracted: 1,
        },
        {
          id: '2',
          promiseContent: '明天不去公园',
          quote: '我答应你明天不去公园',
          dueText: '明天',
          spoken: '我答应你明天不去公园。明天去画画。',
          expectedRetracted: 0,
        },
      ]) {
        const snTc = `BJP0039999000000141${tc.id}`;
        const acctTc = `device-${snTc}`;
        deviceRegistryStore.add(snTc, `r14-p101b-${tc.id}`);
        deviceRegistryStore.setAccountId(snTc, acctTc);
        const tk = `sn-${snTc}-179731002${tc.id}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const persisted = conversationStore.persistTurnByKey({
          accountId: acctTc,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '约定好吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acctTc, [
          {
            type: 'promise',
            content: tc.promiseContent,
            subject: 'xiaoke',
            due_text: tc.dueText,
            source_role: 'assistant',
            source_quote: tc.quote,
            source_msg_id: persisted.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const r = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${snTc}-179731002${tc.id}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '约定好吗',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(r.status, 200);
        assert.equal(
          ((await r.json()) as { retractedMemory: number }).retractedMemory,
          tc.expectedRetracted,
          `P1-01-B(R14) case#${tc.id} 「${tc.spoken}」预期撤回=${tc.expectedRetracted}`,
        );
      }

      // 22d. P1-02(R14): 「明天买一幅画」「后天，画画」「明天不去学校学画画」「后天。画画。」「明天穿好看的衣服」四轮飞行期撤回后 active 全部为 0！
      const dVariants = [
        '明天看漫画',
        '明天买一幅画',
        '后天，画画',
        '明天不去学校学画画',
        '后天。画画。',
        '明天穿好看的衣服',
      ];
      for (let idx = 0; idx < dVariants.length; idx += 1) {
        const dText = dVariants[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: '明天画画', source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: '明天画画', due_text: '明天', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R14): event「明天画画」严禁错绑到「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R14): concern「明天画画」严禁错绑到「${dText}」`);

        const snV = `BJP0039999000000142${idx}`;
        const acctV = `device-${snV}`;
        deviceRegistryStore.add(snV, `r14-p102-flight-${idx}`);
        deviceRegistryStore.setAccountId(snV, acctV);
        profileStore.upsertBasics(acctV, { nickname: `小画${idx}`, gender: '女孩' });

        const tkA = `sn-${snV}-17973101${idx}1:1`;
        const tkB = `sn-${snV}-17973101${idx}2:1`;
        const tkC = `sn-${snV}-17973101${idx}3:1`;
        const tkD = `sn-${snV}-17973101${idx}4:1`;
        const pA = conversationStore.persistTurnByKey({ accountId: acctV, sessionId: 'rtc', turnKey: tkA, userText: '我答应明天不去公园', assistantText: '收到！' });
        const pB = conversationStore.persistTurnByKey({ accountId: acctV, sessionId: 'rtc', turnKey: tkB, userText: '我答应明天不去学校去公园', assistantText: '去公园玩！' });
        const pC = conversationStore.persistTurnByKey({ accountId: acctV, sessionId: 'rtc', turnKey: tkC, userText: '明天画画', assistantText: '画什么呢！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acctV, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '好的呀！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${snV}-17973101${idx}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不去公园', spoken_text: '', retract_turn: true }),
              },
            );
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${snV}-17973101${idx}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: '明天画画', spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: ['明天不去公园', '明天画画'],
                      concerns: [{ content: '明天画画', due_text: '明天' }],
                      promises: [{ by: 'child', content: '明天不去公园', due_text: '明天', evidence: '我答应明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acctV,
          [
            { role: 'user', content: '我答应明天不去公园', id: pA.userMsgId },
            { role: 'assistant', content: '收到！', id: pA.assistantMsgId },
            { role: 'user', content: '我答应明天不去学校去公园', id: pB.userMsgId },
            { role: 'assistant', content: '去公园玩！', id: pB.assistantMsgId },
            { role: 'user', content: '明天画画', id: pC.userMsgId },
            { role: 'assistant', content: '画什么呢！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '好的呀！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );

        const active = memoryItemStore.listByAccount(acctV).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R14) D=「${dText}」四轮飞行期撤回后预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 23. Round-15 终审回归套件（P1-01-A 颐和园/和妈妈一起学滑冰、P1-01-B 去那里玩/去那儿玩/还是要滑冰、P1-02 1幅画/漂亮的画/买画 + 跨句时间合并隔离 + 非投机恢复标志自愈）
  {
    const {
      assistantPromiseSupportedBySpoken,
      memoryItemStore,
      userPromiseSupportedByText,
    } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { armFeedback } = await import('../src/feedback-arm.js');
    const { profileStore } = await import('../src/profile-store.js');
    const { DatabaseSync } = await import('node:sqlite');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 23-0. P1-07-C(R15 加固): 启动后人为将真实键 claimed_key_is_real 篡改为 0，resolveOrClaimLiveFeedbackForTurn 同键重试仍恢复原代次并自愈为 1，绝不误领新代次！
      const acctLiveHeal = 'device-BJP00399990000001500';
      const genFirst = armFeedback(acctLiveHeal);
      const rClaim1 = conversationStore.resolveOrClaimLiveFeedbackForTurn(acctLiveHeal, 'real-live-k1', 'real-live-k1');
      assert.equal(rClaim1.status, 'claimed_new');
      assert.equal(rClaim1.gen, genFirst);
      const genSecond = armFeedback(acctLiveHeal);
      const tamperConn = new DatabaseSync(process.env.CONVERSATION_DB_PATH!);
      tamperConn.prepare('UPDATE feedback_arm_ledger SET claimed_key_is_real = 0 WHERE gen = ?').run(genFirst);
      const rClaimRetry = conversationStore.resolveOrClaimLiveFeedbackForTurn(acctLiveHeal, 'real-live-k1', 'real-live-k1');
      assert.equal(rClaimRetry.status, 'same_turn');
      assert.equal(rClaimRetry.gen, genFirst, '同键重试严禁误认领新代次 genSecond');
      const healedFlag = tamperConn
        .prepare('SELECT claimed_key_is_real, claimed_turn_key FROM feedback_arm_ledger WHERE gen = ?')
        .get(genSecond) as { claimed_key_is_real: number; claimed_turn_key: string | null };
      assert.equal(healedFlag.claimed_turn_key, null, '新代次 genSecond 必须保持未被误占');
      tamperConn.close();

      // 23a. P1-01-A(R15): 地名「颐和园」及伴随介词「和妈妈一起学滑冰」严禁切断否定作用域
      for (const spoken of [
        '我答应你明天不去颐和园学滑冰。',
        '我答应你明天不去公园和妈妈一起学滑冰。',
      ]) {
        const userVersion = spoken.replace(/^我答应你/, '').replace(/。$/, '');
        assert.equal(
          userPromiseSupportedByText('明天滑冰', '明天', '明天', userVersion),
          false,
          `P1-01-A(R15): 「${userVersion}」绝不得支撑「明天滑冰」`,
        );
        assert.equal(
          assistantPromiseSupportedBySpoken('明天滑冰', '我答应你明天', '明天', spoken),
          false,
          `P1-01-A(R15): 「${spoken}」绝不得支撑「明天滑冰」`,
        );
      }
      for (let idx = 0; idx < 2; idx += 1) {
        const spoken = idx === 0 ? '我答应你明天不去颐和园学滑冰。' : '我答应你明天不去公园和妈妈一起学滑冰。';
        const sn = `BJP0039999000000151${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r15-p101a-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-179731101${idx}:1`;
        const fullGen = `${spoken}在家看书吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天去滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-179731101${idx}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天去滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(((await res.json()) as { retractedMemory: number }).retractedMemory, 1);
      }

      // 23b. P1-01-B(R15): 地点指代改口（「去那里玩」「去那儿玩」）与省去趋向助词改口（「明天不去滑冰。不对，明天还是要滑冰。」）均精确撤回
      const r15CasesB = [
        {
          id: '1',
          promiseContent: '明天不去公园',
          quote: '我答应你明天不去公园',
          dueText: '明天',
          spoken: '我答应你明天不去公园。不对，明天还是要去那里玩。',
          expectedRetracted: 1,
        },
        {
          id: '2',
          promiseContent: '明天不去公园',
          quote: '我答应你明天不去公园',
          dueText: '明天',
          spoken: '我答应你明天不去公园。不对，明天还是要去那儿玩。',
          expectedRetracted: 1,
        },
        {
          id: '3',
          promiseContent: '明天不去滑冰',
          quote: '我答应你明天不去滑冰',
          dueText: '明天',
          spoken: '我答应你明天不去滑冰。不对，明天还是要滑冰。',
          expectedRetracted: 1,
        },
        {
          id: '4',
          promiseContent: '明天不去公园玩',
          quote: '我答应你明天不去公园玩',
          dueText: '明天',
          spoken: '我答应你明天不去公园玩。不对，明天还是去公园吧。',
          expectedRetracted: 1,
        },
        {
          id: '5',
          promiseContent: '明天不去公园',
          quote: '我答应你明天不去公园',
          dueText: '明天',
          spoken: '我答应你明天不去公园。明天去画画。',
          expectedRetracted: 0,
        },
      ];
      for (const tc of r15CasesB) {
        const sn = `BJP0039999000000152${tc.id}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r15-p101b-${tc.id}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-179731102${tc.id}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '说定了吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: tc.promiseContent,
            subject: 'xiaoke',
            due_text: tc.dueText,
            source_role: 'assistant',
            source_quote: tc.quote,
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const r = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-179731102${tc.id}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '说定了吗',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(r.status, 200);
        assert.equal(
          ((await r.json()) as { retractedMemory: number }).retractedMemory,
          tc.expectedRetracted,
          `P1-01-B(R15) case#${tc.id} 「${tc.spoken}」预期撤回=${tc.expectedRetracted}`,
        );
      }

      // 23c. P1-02 反例 A(R15): 「明天买1幅画」「明天买一幅漂亮的画」「明天买画」「明天不去颐和园学画画」四轮飞行期撤回 active === 0
      const paintVariants = [
        '明天买1幅画',
        '明天买一幅漂亮的画',
        '明天买画',
        '明天不去颐和园学画画',
      ];
      for (let idx = 0; idx < paintVariants.length; idx += 1) {
        const dText = paintVariants[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: '明天画画', source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: '明天画画', due_text: '明天', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02A(R15) event 严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02A(R15) concern 严禁错绑「${dText}」`);

        const sn = `BJP0039999000000153${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r15-p102a-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小艺${idx}`, gender: '女孩' });

        const tkA = `sn-${sn}-17973111${idx}1:1`;
        const tkB = `sn-${sn}-17973111${idx}2:1`;
        const tkC = `sn-${sn}-17973111${idx}3:1`;
        const tkD = `sn-${sn}-17973111${idx}4:1`;
        const pA = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkA, userText: '我答应明天不去公园', assistantText: '收到！' });
        const pB = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkB, userText: '我答应明天不去学校去公园', assistantText: '去公园玩！' });
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: '明天画画', assistantText: '画什么呢！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '真棒！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973111${idx}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不去公园', spoken_text: '', retract_turn: true }),
              },
            );
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973111${idx}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: '明天画画', spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: ['明天不去公园', '明天画画'],
                      concerns: [{ content: '明天画画', due_text: '明天' }],
                      promises: [{ by: 'child', content: '明天不去公园', due_text: '明天', evidence: '我答应明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '我答应明天不去公园', id: pA.userMsgId },
            { role: 'assistant', content: '收到！', id: pA.assistantMsgId },
            { role: 'user', content: '我答应明天不去学校去公园', id: pB.userMsgId },
            { role: 'assistant', content: '去公园玩！', id: pB.assistantMsgId },
            { role: 'user', content: '明天画画', id: pC.userMsgId },
            { role: 'assistant', content: '画什么呢！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '真棒！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02A(R15) D=「${dText}」预期 active=0`);
      }

      // 23d. P1-02 反例 B(R15): 「明天在家。后天，去公园。」「明天在家。后天。去公园。」「明天在家，后天去公园」「明天喜欢公园」严禁跨时间域拼出「明天去公园」
      const parkTimeVariants = [
        '明天在家。后天，去公园。',
        '明天在家。后天。去公园。',
        '明天在家，后天去公园',
        '明天喜欢公园',
      ];
      for (let idx = 0; idx < parkTimeVariants.length; idx += 1) {
        const dText = parkTimeVariants[idx]!;
        const sn = `BJP0039999000000154${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r15-p102b-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小园${idx}`, gender: '男孩' });

        const tkA = `sn-${sn}-17973112${idx}1:1`;
        const tkB = `sn-${sn}-17973112${idx}2:1`;
        const tkC = `sn-${sn}-17973112${idx}3:1`;
        const tkD = `sn-${sn}-17973112${idx}4:1`;
        const pA = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkA, userText: '我答应明天不去公园', assistantText: '好的！' });
        const pB = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkB, userText: '我喜欢小猫', assistantText: '小猫真可爱！' });
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: '明天去公园', assistantText: '去公园啦！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '安排好啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973112${idx}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不去公园', spoken_text: '', retract_turn: true }),
              },
            );
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973112${idx}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: '明天去公园', spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: ['明天去公园'],
                      concerns: [{ content: '明天去公园', due_text: '明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '我答应明天不去公园', id: pA.userMsgId },
            { role: 'assistant', content: '好的！', id: pA.assistantMsgId },
            { role: 'user', content: '我喜欢小猫', id: pB.userMsgId },
            { role: 'assistant', content: '小猫真可爱！', id: pB.assistantMsgId },
            { role: 'user', content: '明天去公园', id: pC.userMsgId },
            { role: 'assistant', content: '去公园啦！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '安排好啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02B(R15) D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 24. Round-16 终审回归套件（P1-01-A 伴随继续学滑冰/或去滑冰/或者去滑冰、P1-01-B 去那里踢球/滑冰/玩滑梯 vs 去学校踢球、P1-02 把画送给妈妈/装饰画/后天才去公园/公园在旁边/上午公园闭园/早上公园有活动）
  {
    const {
      hasDirectionalActionInText,
      memoryItemStore,
    } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      assert.equal(hasDirectionalActionInText('明天去公园'), true, 'P1-02(R16): 含时间前缀「明天去公园」必须识别为方向谓词');

      // 24a. P1-01-A(R16): 伴随情态「和妈妈一起继续学滑冰 / 去滑冰」及否定析取「不会去公园或去滑冰 / 或者去滑冰」均保持否定域
      const r16CasesA = [
        '我答应你明天不去公园和妈妈一起继续学滑冰。',
        '我答应你明天不去公园和妈妈一起去滑冰。',
        '我答应你明天不会去公园或去滑冰。',
        '我答应你明天不会去公园或者去滑冰。',
      ];
      for (let idx = 0; idx < r16CasesA.length; idx += 1) {
        const spoken = r16CasesA[idx]!;
        const sn = `BJP0039999000000161${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r16-p101a-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-179731201${idx}:1`;
        const fullGen = `${spoken}在家休息吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-179731201${idx}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-01-A(R16) 「${spoken}」必须撤回错误正向承诺「明天滑冰」`,
        );
      }

      // 24b. P1-01-B(R16): 地点指代后接带宾语的目的动作（「去那里踢球」「去那里滑冰」「去那儿玩滑梯」）撤回=1，不同地点（「去学校踢球」）撤回=0
      const r16CasesB = [
        { tail: '去那里踢球。', expected: 1 },
        { tail: '去那里滑冰。', expected: 1 },
        { tail: '去那儿玩滑梯。', expected: 1 },
        { tail: '去学校踢球。', expected: 0 },
      ];
      for (let idx = 0; idx < r16CasesB.length; idx += 1) {
        const tc = r16CasesB[idx]!;
        const spoken = `我答应你明天不去公园。不对，明天还是要${tc.tail}`;
        const sn = `BJP0039999000000162${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r16-p101b-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-179731202${idx}:1`;
        const fullGen = `${spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '去不去呀',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-179731202${idx}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '去不去呀',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R16) 「${spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 24c. P1-02(R16) 画画名词变体：把字句「把画送给妈妈 / 把画挂起来」及复合名词「一幅装饰画」四轮飞行期撤回 active === 0
      const r16PaintD = [
        '明天把画送给妈妈',
        '明天把画挂起来',
        '明天买一幅装饰画',
      ];
      for (let idx = 0; idx < r16PaintD.length; idx += 1) {
        const dText = r16PaintD[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: '明天画画', source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: '明天画画', due_text: '明天', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R16) event 严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R16) concern 严禁错绑「${dText}」`);

        const sn = `BJP0039999000000163${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r16-p102c-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小美${idx}`, gender: '女孩' });

        const tkA = `sn-${sn}-17973121${idx}1:1`;
        const tkB = `sn-${sn}-17973121${idx}2:1`;
        const tkC = `sn-${sn}-17973121${idx}3:1`;
        const tkD = `sn-${sn}-17973121${idx}4:1`;
        const pA = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkA, userText: '我答应明天不去公园', assistantText: '收到！' });
        const pB = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkB, userText: '我答应明天不去学校去公园', assistantText: '去公园玩！' });
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: '明天画画', assistantText: '画什么呢！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '真孝顺！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973121${idx}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不去公园', spoken_text: '', retract_turn: true }),
              },
            );
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973121${idx}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: '明天画画', spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: ['明天不去公园', '明天画画'],
                      concerns: [{ content: '明天画画', due_text: '明天' }],
                      promises: [{ by: 'child', content: '明天不去公园', due_text: '明天', evidence: '我答应明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '我答应明天不去公园', id: pA.userMsgId },
            { role: 'assistant', content: '收到！', id: pA.assistantMsgId },
            { role: 'user', content: '我答应明天不去学校去公园', id: pB.userMsgId },
            { role: 'assistant', content: '去公园玩！', id: pB.assistantMsgId },
            { role: 'user', content: '明天画画', id: pC.userMsgId },
            { role: 'assistant', content: '画什么呢！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '真孝顺！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R16) D=「${dText}」预期 active=0`);
      }

      // 24d. P1-02(R16) 方向与无标点时间域变体：「明天在家后天才去公园」「明天去学校，公园在旁边」「明天上午公园闭园」「明天早上公园有活动」「明天从公园去学校」active === 0
      const r16ParkD = [
        '明天在家后天才去公园',
        '明天去学校，公园在旁边',
        '明天上午公园闭园',
        '明天早上公园有活动',
        '明天从公园去学校',
      ];
      for (let idx = 0; idx < r16ParkD.length; idx += 1) {
        const dText = r16ParkD[idx]!;
        const sn = `BJP0039999000000164${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r16-p102d-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小树${idx}`, gender: '男孩' });

        const tkA = `sn-${sn}-17973122${idx}1:1`;
        const tkB = `sn-${sn}-17973122${idx}2:1`;
        const tkC = `sn-${sn}-17973122${idx}3:1`;
        const tkD = `sn-${sn}-17973122${idx}4:1`;
        const pA = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkA, userText: '我答应明天不去公园', assistantText: '好的！' });
        const pB = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkB, userText: '我喜欢小猫', assistantText: '小猫真可爱！' });
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: '明天去公园', assistantText: '去公园啦！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973122${idx}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不去公园', spoken_text: '', retract_turn: true }),
              },
            );
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973122${idx}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: '明天去公园', spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: ['明天去公园'],
                      concerns: [{ content: '明天去公园', due_text: '明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '我答应明天不去公园', id: pA.userMsgId },
            { role: 'assistant', content: '好的！', id: pA.assistantMsgId },
            { role: 'user', content: '我喜欢小猫', id: pB.userMsgId },
            { role: 'assistant', content: '小猫真可爱！', id: pB.assistantMsgId },
            { role: 'user', content: '明天去公园', id: pC.userMsgId },
            { role: 'assistant', content: '去公园啦！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R16) D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 25. Round-17 终审回归套件（P1-01-A 或是/或者是/和他们一起/和你们一起、P1-01-B 去一趟 vs 去公园旁边的学校、P1-02 有画要展出/画会被挂在墙上/去学校看公园的照片/收到公园的门票/后天妈妈才去公园）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 25a. P1-01-A(R17): 析取变体「或者是去滑冰 / 或是去滑冰」及复数伴随人称「和他们一起去滑冰 / 和你们一起去滑冰」均保持否定域
      const r17CasesA = [
        '我答应你明天不会去公园或者是去滑冰。',
        '我答应你明天不会去公园或是去滑冰。',
        '我答应你明天不去公园和他们一起去滑冰。',
        '我答应你明天不去公园和你们一起去滑冰。',
      ];
      for (let idx = 0; idx < r17CasesA.length; idx += 1) {
        const spoken = r17CasesA[idx]!;
        const sn = `BJP0039999000000171${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r17-p101a-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-179731301${idx}:1`;
        const fullGen = `${spoken}在家休息吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-179731301${idx}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-01-A(R17) 「${spoken}」必须撤回错误正向承诺「明天滑冰」`,
        );
      }

      // 25b. P1-01-B(R17): 量词省略目的地「去一趟。」撤回=1，外部方位定语修饰不同中心目的地「去公园旁边的学校。」撤回=0
      const r17CasesB = [
        { tail: '去一趟。', expected: 1 },
        { tail: '去公园旁边的学校。', expected: 0 },
      ];
      for (let idx = 0; idx < r17CasesB.length; idx += 1) {
        const tc = r17CasesB[idx]!;
        const spoken = `我答应你明天不去公园。不对，明天还是要${tc.tail}`;
        const sn = `BJP0039999000000172${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r17-p101b-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-179731302${idx}:1`;
        const fullGen = `${spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-179731302${idx}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R17) 「${spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 25c. P1-02(R17) 存在句与情态被动句名词「画」：「明天有画要展出」「明天画会被挂在墙上」active === 0
      const r17PaintD = [
        '明天有画要展出',
        '明天画会被挂在墙上',
      ];
      for (let idx = 0; idx < r17PaintD.length; idx += 1) {
        const dText = r17PaintD[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: '明天画画', source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: '明天画画', due_text: '明天', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R17) event 严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R17) concern 严禁错绑「${dText}」`);

        const sn = `BJP0039999000000173${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r17-p102c-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小展${idx}`, gender: '女孩' });

        const tkA = `sn-${sn}-17973131${idx}1:1`;
        const tkB = `sn-${sn}-17973131${idx}2:1`;
        const tkC = `sn-${sn}-17973131${idx}3:1`;
        const tkD = `sn-${sn}-17973131${idx}4:1`;
        const pA = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkA, userText: '我答应明天不去公园', assistantText: '收到！' });
        const pB = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkB, userText: '我答应明天不去学校去公园', assistantText: '去公园玩！' });
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: '明天画画', assistantText: '画什么呢！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '太棒了！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973131${idx}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不去公园', spoken_text: '', retract_turn: true }),
              },
            );
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973131${idx}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: '明天画画', spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: ['明天不去公园', '明天画画'],
                      concerns: [{ content: '明天画画', due_text: '明天' }],
                      promises: [{ by: 'child', content: '明天不去公园', due_text: '明天', evidence: '我答应明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '我答应明天不去公园', id: pA.userMsgId },
            { role: 'assistant', content: '收到！', id: pA.assistantMsgId },
            { role: 'user', content: '我答应明天不去学校去公园', id: pB.userMsgId },
            { role: 'assistant', content: '去公园玩！', id: pB.assistantMsgId },
            { role: 'user', content: '明天画画', id: pC.userMsgId },
            { role: 'assistant', content: '画什么呢！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '太棒了！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R17) D=「${dText}」预期 active=0`);
      }

      // 25d. P1-02(R17) 跨目的宾语/结果补语/亲属主语：「明天去学校看公园的照片」「明天收到公园的门票」「明天在家后天妈妈才去公园」「明天去公园旁边的学校」active === 0
      const r17ParkD = [
        '明天去学校看公园的照片',
        '明天收到公园的门票',
        '明天在家后天妈妈才去公园',
        '明天去公园旁边的学校',
      ];
      for (let idx = 0; idx < r17ParkD.length; idx += 1) {
        const dText = r17ParkD[idx]!;
        const sn = `BJP0039999000000174${idx}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r17-p102d-${idx}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小票${idx}`, gender: '男孩' });

        const tkA = `sn-${sn}-17973132${idx}1:1`;
        const tkB = `sn-${sn}-17973132${idx}2:1`;
        const tkC = `sn-${sn}-17973132${idx}3:1`;
        const tkD = `sn-${sn}-17973132${idx}4:1`;
        const pA = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkA, userText: '我答应明天不去公园', assistantText: '好的！' });
        const pB = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkB, userText: '我喜欢小猫', assistantText: '小猫真可爱！' });
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: '明天去公园', assistantText: '去公园啦！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973132${idx}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkA, user_text: '我答应明天不去公园', spoken_text: '', retract_turn: true }),
              },
            );
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973132${idx}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: '明天去公园', spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: ['明天去公园'],
                      concerns: [{ content: '明天去公园', due_text: '明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '我答应明天不去公园', id: pA.userMsgId },
            { role: 'assistant', content: '好的！', id: pA.assistantMsgId },
            { role: 'user', content: '我喜欢小猫', id: pB.userMsgId },
            { role: 'assistant', content: '小猫真可爱！', id: pB.assistantMsgId },
            { role: 'user', content: '明天去公园', id: pC.userMsgId },
            { role: 'assistant', content: '去公园啦！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R17) D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 26. Round-18 终审回归套件（P1-01-A 或是一起/或者是一起/顿号共享否定、P1-01-B 公立幼儿园/到公园玩/到公园去/到学校去/公园外、P1-02 公立幼儿园/参加公园摄影展/后天我的妈妈才去公园/公园外/画会在学校展出/我的画要送给妈妈/逐段顺序时间域）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 26a. P1-01-A(R18): 「或是一起去滑冰 / 或者是一起去滑冰 / 或是和妈妈一起去滑冰 / 、去滑冰 / 不滑冰、游泳」共享否定域
      const r18CasesA = [
        '我答应你明天不会去公园或是一起去滑冰。',
        '我答应你明天不会去公园或者是一起去滑冰。',
        '我答应你明天不会去公园或是和妈妈一起去滑冰。',
        '我答应你明天不会去公园、去滑冰。',
        '我答应你明天不滑冰、游泳。',
      ];
      for (let idx = 0; idx < r18CasesA.length; idx += 1) {
        const spoken = r18CasesA[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900001810${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r18-p101a-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973180${pad}:1`;
        const fullGen = `${spoken}在家下棋吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973180${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-01-A(R18) 「${spoken}」必须撤回错误正向承诺「明天滑冰」`,
        );
      }

      // 26b. P1-01-B(R18): 连续中心语与「去↔到」方向等价校验
      const r18CasesB = [
        { tail: '去公立幼儿园。', expected: 0 },
        { tail: '去爸爸的办公园区。', expected: 0 },
        { tail: '去公园外。', expected: 0 },
        { tail: '去公园门口接妈妈。', expected: 0 },
        { tail: '到学校去。', expected: 0 },
        { tail: '到公园玩。', expected: 1 },
        { tail: '到公园去。', expected: 1 },
        { tail: '到那里去。', expected: 1 },
        { tail: '去森林公园。', expected: 1 },
        { tail: '去公园里面玩。', expected: 1 },
      ];
      for (let idx = 0; idx < r18CasesB.length; idx += 1) {
        const tc = r18CasesB[idx]!;
        const spoken = `我答应你明天不去公园。不对，明天还是要${tc.tail}`;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900001820${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r18-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973182${pad}:1`;
        const fullGen = `${spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973182${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R18) 「${spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 26c. P1-02(R18) 隔介词情态句与领属句名词「画」：「明天画会在学校展出」「明天画在学校展出」「明天我的画要送给妈妈」「明天小宇的画得奖了」「明天去学校交画」active === 0
      const r18PaintD = [
        '明天画会在学校展出',
        '明天画在学校展出',
        '明天我的画要送给妈妈',
        '明天小宇的画得奖了',
        '明天去学校交画',
      ];
      for (let idx = 0; idx < r18PaintD.length; idx += 1) {
        const dText = r18PaintD[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: '明天画画', source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: '明天画画', due_text: '明天', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R18) event 严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R18) concern 严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900001830${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r18-p102c-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小画${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973183${pad}3:1`;
        const tkD = `sn-${sn}-17973183${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: '明天画画', assistantText: '画什么呢！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '太棒了！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973183${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: '明天画画', spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: ['明天画画'],
                      concerns: [{ content: '明天画画', due_text: '明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '明天画画', id: pC.userMsgId },
            { role: 'assistant', content: '画什么呢！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '太棒了！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R18) D=「${dText}」预期 active=0，实际=${active.length}`);
      }

      // 26d. P1-02(R18) 跨词包假阳性/双字目的动词/带定语主语/单字外部方位：「明天去公立幼儿园」「明天去办公园区」「明天去学校参加公园摄影展」「明天在家后天我的妈妈才去公园」「明天在家后天小宇才去公园」「明天去公园外」「明天去公园门口等妈妈」active === 0
      const r18ParkD = [
        '明天去公立幼儿园',
        '明天去办公园区',
        '明天去学校参加公园摄影展',
        '明天在家后天我的妈妈才去公园',
        '明天在家后天小宇才去公园',
        '明天去公园外',
        '明天去公园门口等妈妈',
      ];
      for (let idx = 0; idx < r18ParkD.length; idx += 1) {
        const dText = r18ParkD[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900001840${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r18-p102d-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小园${idx}`, gender: '男孩' });

        const tkC = `sn-${sn}-17973184${pad}3:1`;
        const tkD = `sn-${sn}-17973184${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: '明天去公园', assistantText: '去公园啦！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973184${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: '明天去公园', spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: ['明天去公园'],
                      concerns: [{ content: '明天去公园', due_text: '明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '明天去公园', id: pC.userMsgId },
            { role: 'assistant', content: '去公园啦！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R18) D=「${dText}」预期 active=0，实际=${active.length}`);
      }

      // 26e. P1-02(R18) 句内多时间段顺序覆盖（「明天在家后天去公园接着滑冰」不得绑「明天滑冰」）与实义动词双字词边界（「明天逛公立幼儿园」不得绑「明天逛公园」）
      const r18Extra = [
        { fact: '明天滑冰', dText: '明天在家后天去公园接着滑冰' },
        { fact: '明天逛公园', dText: '明天逛公立幼儿园' },
      ];
      for (let idx = 0; idx < r18Extra.length; idx += 1) {
        const { fact, dText } = r18Extra[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: '明天', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R18) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R18) concern「${fact}」严禁错绑「${dText}」`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 27. Round-19 终审回归套件（P1-01-A 开放人名伴随、P1-01-B 等妈妈/放风筝/划船与带动作地点改口、P1-02-A 带动作方向/处所中心语、P1-02-B 独立裸时间分句覆盖、P1-02-C 并列名词主语「画」）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 27a. P1-01-A(R19): 开放式人名/昵称/称谓伴随短语（「和小宇一起」「陪朵朵」「跟王老师一起」）继承共享前导否定
      const r19CasesA = [
        '我答应你明天不会去公园或是和小宇一起去滑冰。',
        '我答应你明天不会去公园或是陪朵朵去滑冰。',
        '我答应你明天不会去公园或是跟王老师一起去滑冰。',
        '我答应你明天不去公园和小宇一起去滑冰。',
      ];
      for (let idx = 0; idx < r19CasesA.length; idx += 1) {
        const spoken = r19CasesA[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900001910${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r19-p101a-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973190${pad}:1`;
        const fullGen = `${spoken}在家拼积木吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973190${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-01-A(R19) 「${spoken}」必须撤回错误正向承诺「明天滑冰」`,
        );
      }

      // 27b. P1-01-B(R19): 目的动词扩展（「等妈妈 / 接妈妈 / 放风筝 / 划船 / 荡秋千」）与带动作地点冲突保护
      const r19CasesB = [
        { promise: '明天不去公园', quote: '我答应你明天不去公园', tail: '去公园等妈妈。', expected: 1 },
        { promise: '明天不去公园', quote: '我答应你明天不去公园', tail: '去公园接妈妈。', expected: 1 },
        { promise: '明天不去公园', quote: '我答应你明天不去公园', tail: '去公园放风筝。', expected: 1 },
        { promise: '明天不去公园', quote: '我答应你明天不去公园', tail: '去公园划船。', expected: 1 },
        { promise: '明天不去公园', quote: '我答应你明天不去公园', tail: '去公园荡秋千。', expected: 1 },
        { promise: '明天不去公园玩', quote: '我答应你明天不去公园玩', tail: '去公园对面的学校玩。', expected: 0 },
        { promise: '明天不去公园玩', quote: '我答应你明天不去公园玩', tail: '去公园玩。', expected: 1 },
      ];
      for (let idx = 0; idx < r19CasesB.length; idx += 1) {
        const tc = r19CasesB[idx]!;
        const spoken = `${tc.quote}。不对，明天还是要${tc.tail}`;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900001920${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r19-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973192${pad}:1`;
        const fullGen = `${spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: tc.promise,
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: tc.quote,
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973192${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R19) 「${spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 27c. P1-02-A/B/C(R19): 带动作方向/处所中心语、独立裸时间分句覆盖、并列名词主语「画」真实全链路 active === 0
      const r19P102Cases = [
        { cText: '明天去公园玩', fact: '明天去公园玩', dText: '明天去公园对面的学校玩' },
        { cText: '明天去公园玩', fact: '明天去公园玩', dText: '明天在公园对面的学校玩' },
        { cText: '明天在公园玩', fact: '明天在公园玩', dText: '明天在公园对面的学校玩' },
        { cText: '明天去公园滑冰', fact: '明天去公园滑冰', dText: '明天去公园旁边的体育馆滑冰' },
        { cText: '明天去公园', fact: '明天去公园', dText: '明天在家，后天，去公园' },
        { cText: '明天去公园', fact: '明天去公园', dText: '明天写作业，下周末，去公园' },
        { cText: '明天滑冰', fact: '明天滑冰', dText: '明天在家，后天，我答应你，去滑冰' },
        { cText: '明天画画', fact: '明天画画', dText: '明天画和照片一起展出' },
        { cText: '明天画画', fact: '明天画画', dText: '明天照片和画一起展出' },
        { cText: '明天画画', fact: '明天画画', dText: '明天画、书法和摄影在学校展览' },
        { cText: '明天画画', fact: '明天画画', dText: '明天手工和画送给妈妈' },
      ];
      for (let idx = 0; idx < r19P102Cases.length; idx += 1) {
        const { cText, fact, dText } = r19P102Cases[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: '明天', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R19) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R19) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900001930${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r19-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小测${idx}`, gender: '男孩' });

        const tkC = `sn-${sn}-17973193${pad}3:1`;
        const tkD = `sn-${sn}-17973193${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: cText, assistantText: '好呀！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973193${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: '明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R19) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 28. Round-20 终审回归套件（P1-01-A 无一起普通姓名伴随、P1-01-B 等一会儿/待一会儿/转一圈与跨周建议不误撤、P1-02-A 前置集合点与游玩目的地分离、P1-02-B 跨轴宏观时间覆盖、P1-02-C 一并/悉数/正式展出名词「画」）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 28a. P1-01-A(R20): 普通姓名缺少「一起」时的伴随结构（「和李明去滑冰 / 跟张飞学滑冰 / 陪欧阳娜娜去滑冰 / 不去公园和李明去滑冰」）继承前导否定
      const r20CasesA = [
        '我答应你明天不会去公园或是和李明去滑冰。',
        '我答应你明天不会去公园或是跟张飞学滑冰。',
        '我答应你明天不会去公园或是陪欧阳娜娜去滑冰。',
        '我答应你明天不去公园和李明去滑冰。',
      ];
      for (let idx = 0; idx < r20CasesA.length; idx += 1) {
        const spoken = r20CasesA[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002010${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r20-p101a-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973200${pad}:1`;
        const fullGen = `${spoken}在家看绘本吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973200${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-01-A(R20) 「${spoken}」必须撤回错误正向承诺「明天滑冰」`,
        );
      }

      // 28b. P1-01-B(R20): 时量补语目的动词（「去公园等一会儿 / 等会儿 / 待一会儿 / 转一圈」撤回=1）与跨周改期不误撤（「下周我们再去公园吧」撤回=0）
      const r20CasesB = [
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园等一会儿。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园等会儿。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园待一会儿。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园转一圈。', expected: 1 },
        { spoken: '我答应你明天不去公园。下周我们再去公园吧。', expected: 0 },
      ];
      for (let idx = 0; idx < r20CasesB.length; idx += 1) {
        const tc = r20CasesB[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002020${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r20-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973202${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973202${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R20) 「${tc.spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 28c. P1-02-A/B/C(R20): 前置集合点与实际游玩地分离、跨轴宏观时间覆盖（下周/下个月/改天）、一并/悉数展出名词「画」全链路 active === 0
      const r20P102Cases = [
        { cText: '明天去公园玩', fact: '明天去公园玩', dText: '明天在公园集合后去学校玩' },
        { cText: '明天去公园玩', fact: '明天去公园玩', dText: '明天在公园集合去学校玩' },
        { cText: '明天去公园玩', fact: '明天去公园玩', dText: '明天去公园集合后在学校玩' },
        { cText: '明天去公园', fact: '明天去公园', dText: '明天在家，下周，去公园' },
        { cText: '明天去公园', fact: '明天去公园', dText: '明天在家，下个月，去公园' },
        { cText: '明天去公园', fact: '明天去公园', dText: '明天在家，改天，去公园' },
        { cText: '明天画画', fact: '明天画画', dText: '明天照片和画一并展出' },
        { cText: '明天画画', fact: '明天画画', dText: '明天画和照片一并展出' },
        { cText: '明天画画', fact: '明天画画', dText: '明天画悉数在礼堂正式展出' },
      ];
      for (let idx = 0; idx < r20P102Cases.length; idx += 1) {
        const { cText, fact, dText } = r20P102Cases[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: '明天', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R20) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R20) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002030${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r20-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小核${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973203${pad}3:1`;
        const tkD = `sn-${sn}-17973203${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: cText, assistantText: '好呀！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973203${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: '明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R20) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 29. Round-21 终审回归套件（P1-01-A 复合多字称谓不提前截断、P1-01-B 动量补语转两圈/转一转与下个星期不误撤、P1-02-B 下个星期/下个礼拜/过几天跨轴时间替换、P1-02-C 子句级被动/展出谓词名词「画」）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 29a. P1-01-A(R21): 四字及以上复合伴随称谓（「和爸爸妈妈去滑冰 / 和小王老师去滑冰 / 和隔壁班的小王老师去滑冰」）最长匹配锚定谓词头
      const r21CasesA = [
        '我答应你明天不会去公园或是和爸爸妈妈去滑冰。',
        '我答应你明天不会去公园或是和小王老师去滑冰。',
        '我答应你明天不会去公园或是和隔壁班的小王老师去滑冰。',
        '我答应你明天不去公园和爸爸妈妈去滑冰。',
        '我答应你明天不去公园和小王老师去滑冰。',
      ];
      for (let idx = 0; idx < r21CasesA.length; idx += 1) {
        const spoken = r21CasesA[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002110${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r21-p101a-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973210${pad}:1`;
        const fullGen = `${spoken}在家做手工吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973210${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-01-A(R21) 「${spoken}」必须撤回错误正向承诺「明天滑冰」`,
        );
      }

      // 29b. P1-01-B(R21): 动量补语与动词重叠（「去公园转两圈 / 转一转 / 绕三圈 / 瞧一瞧」撤回=1）与「下个星期 / 下个礼拜 / 过几天」不误撤（撤回=0）
      const r21CasesB = [
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园转两圈。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园转一转。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园绕三圈。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园瞧一瞧。', expected: 1 },
        { spoken: '我答应你明天不去公园。下个星期我们再去公园吧。', expected: 0 },
        { spoken: '我答应你明天不去公园。下个礼拜我们再去公园吧。', expected: 0 },
        { spoken: '我答应你明天不去公园。过几天我们再去公园吧。', expected: 0 },
      ];
      for (let idx = 0; idx < r21CasesB.length; idx += 1) {
        const tc = r21CasesB[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002120${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r21-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973212${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973212${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R21) 「${tc.spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 29c. P1-02-B/C(R21): 「下个星期 / 下个礼拜 / 过几天」宏观时间替换 + 子句级展出/被动谓词名词「画」全链路 active === 0
      const r21P102Cases = [
        { cText: '明天去公园', fact: '明天去公园', dText: '明天在家，下个星期去公园' },
        { cText: '明天去公园', fact: '明天去公园', dText: '明天在家，下个星期，去公园' },
        { cText: '明天去公园', fact: '明天去公园', dText: '明天在家，下个礼拜去公园' },
        { cText: '明天去公园', fact: '明天去公园', dText: '明天在家，过几天去公园' },
        { cText: '明天画画', fact: '明天画画', dText: '明天画统一在礼堂展出' },
        { cText: '明天画画', fact: '明天画画', dText: '明天画首次公开展出' },
        { cText: '明天画画', fact: '明天画画', dText: '明天画都会被展出' },
        { cText: '明天画画', fact: '明天画画', dText: '明天画按年级分批在走廊展览' },
        { cText: '明天画画', fact: '明天画画', dText: '明天画统一交给老师' },
      ];
      for (let idx = 0; idx < r21P102Cases.length; idx += 1) {
        const { cText, fact, dText } = r21P102Cases[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: '明天', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R21) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R21) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002130${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r21-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小验${idx}`, gender: '男孩' });

        const tkC = `sn-${sn}-17973213${pad}3:1`;
        const tkD = `sn-${sn}-17973213${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: cText, assistantText: '好呀！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973213${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: '明天' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R21) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 30. Round-22 终审回归套件（P1-01-A 地点后长定语伴随称谓、P1-01-B 走两圈/走两步/走走动量与重叠、P1-02-B 过几天vs前几天/过三天vs五天后相对时间偏移互斥、P1-02-C 介词短语+处置谓词名词「画」）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 30a. P1-01-A(R22): 地点后的长定语伴随称谓（「不去公园和隔壁班的小王老师去滑冰」「不去公园和教滑冰的李老师去滑冰」）保持否定作用域
      const r22CasesA = [
        '我答应你明天不去公园和隔壁班的小王老师去滑冰。',
        '我答应你明天不去公园和教滑冰的李老师去滑冰。',
        '我答应你明天不去公园和二年级三班的小明同学去滑冰。',
      ];
      for (let idx = 0; idx < r22CasesA.length; idx += 1) {
        const spoken = r22CasesA[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002210${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r22-p101a-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973220${pad}:1`;
        const fullGen = `${spoken}在家搭乐高吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973220${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-01-A(R22) 「${spoken}」必须撤回错误正向承诺「明天滑冰」`,
        );
      }

      // 30b. P1-01-B(R22): 「去公园走两圈 / 走两步 / 走走 / 溜两圈」均识别目的谓词并命中目的地「公园」（撤回=1）
      const r22CasesB = [
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园走两圈。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园走两步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园走走。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园溜两圈。', expected: 1 },
      ];
      for (let idx = 0; idx < r22CasesB.length; idx += 1) {
        const tc = r22CasesB[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002220${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r22-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973222${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973222${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R22) 「${tc.spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 30c. P1-02-B/C(R22): 过去vs将来相对偏移（「过几天」vs「前几天」、「过三天」vs「五天后」、「三天后」vs「三天前」）与介词+处置谓词名词「画」（「按年级统一交给老师」）active === 0
      const r22P102Cases = [
        { cText: '过几天去公园', fact: '过几天去公园', due: '过几天', dText: '前几天去了公园' },
        { cText: '过三天去公园', fact: '过三天去公园', due: '过三天', dText: '五天后去公园' },
        { cText: '三天后去公园', fact: '三天后去公园', due: '三天后', dText: '三天前去了公园' },
        { cText: '三天后去公园', fact: '三天后去公园', due: '三天后', dText: '三天后在家，五天后去公园' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画按年级统一交给老师' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画分班级依次交给班主任' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画给老师检查' },
      ];
      for (let idx = 0; idx < r22P102Cases.length; idx += 1) {
        const { cText, fact, due, dText } = r22P102Cases[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: due, source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R22) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R22) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002230${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r22-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小准${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973223${pad}3:1`;
        const tkD = `sn-${sn}-17973223${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: cText, assistantText: '好呀！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973223${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R22) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 31. Round-23 终审回归套件（P1-01-A 关系从句动词开头跟/陪/带伴随短语、P1-01-B 目的地后伴随短语+走两圈及散散步AAB离合词重叠、P1-02-B 无逗号「去了公园」切分与小时/分钟级相对时间互斥、P1-02-C 交到/交上去及需要/应该情态处置名词「画」）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 31a. P1-01-A(R23): 关系从句以动词开头且使用纯介词「跟/陪/带」（如「跟教数学的李老师去滑冰」「陪爱笑的小宇去滑冰」）保持否定作用域
      const r23CasesA = [
        '我答应你明天不去公园跟教数学的李老师去滑冰。',
        '我答应你明天不去公园陪爱画画的小宇去滑冰。',
        '我答应你明天不会去公园或是跟教数学的李老师去滑冰。',
      ];
      for (let idx = 0; idx < r23CasesA.length; idx += 1) {
        const spoken = r23CasesA[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002310${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r23-p101a-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973230${pad}:1`;
        const fullGen = `${spoken}在家读绘本吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973230${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-01-A(R23) 「${spoken}」必须撤回错误正向承诺「明天滑冰」`,
        );
      }

      // 31b. P1-01-B(R23): 目的地后紧跟伴随短语（「去公园和妈妈走两圈」）及 AAB 离合词重叠（「去公园散散步 / 溜溜弯」）撤回=1
      const r23CasesB = [
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈走两圈。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园散散步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园跟爸爸溜溜弯。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园一起走两圈。', expected: 1 },
      ];
      for (let idx = 0; idx < r23CasesB.length; idx += 1) {
        const tc = r23CasesB[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002320${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r23-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973232${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973232${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R23) 「${tc.spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 31c. P1-02-B/C(R23): 无逗号「三天后在家五天前去了公园」、小时/分钟相对偏移（「两小时后」vs「两小时前」）、结果趋向补语与情态处置名词「画」（「交到教务处 / 交上去 / 需要交给老师」）active === 0
      const r23P102Cases = [
        { cText: '三天后去公园', fact: '三天后去公园', due: '三天后', dText: '三天后在家五天前去了公园' },
        { cText: '两小时后去公园', fact: '两小时后去公园', due: '两小时后', dText: '两小时前去了公园' },
        { cText: '三十分钟后去公园', fact: '三十分钟后去公园', due: '三十分钟后', dText: '三十分钟前去了公园' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画按年级统一交到教务处' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画按年级交上去' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画需要交给老师' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画应该放到讲台上' },
      ];
      for (let idx = 0; idx < r23P102Cases.length; idx += 1) {
        const { cText, fact, due, dText } = r23P102Cases[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: due, source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R23) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R23) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002330${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r23-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小严${idx}`, gender: '男孩' });

        const tkC = `sn-${sn}-17973233${pad}3:1`;
        const tkD = `sn-${sn}-17973233${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: cText, assistantText: '好呀！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973233${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R23) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 32. Round-24 终审回归套件（P1-01-A 情态/时间/方向/否定开头关系从句伴随、P1-01-B 离合词插量词散个步/散会儿步、P1-02-B 半小时vs一个半小时vs两个半小时复合偏移、P1-02-C 一定要交给/放在讲台上及把太阳画在纸上正向动词保护）
  {
    const { memoryItemStore, extractActionVerbsFromText } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');

    assert.deepEqual(
      extractActionVerbsFromText('明天把太阳画在纸上'),
      ['画'],
      'P1-02-C(R24): 「明天把太阳画在纸上」中的「画」为真实绘画动作动词，绝不得被误掩码',
    );
    assert.deepEqual(
      extractActionVerbsFromText('明天把画送给妈妈'),
      ['送'],
      'P1-02-C(R24): 「明天把画送给妈妈」中的「画」为把字宾语名词，必须被精确掩码',
    );

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 32a. P1-01-A(R24): 情态/时间/趋向/否定开头的关系从句伴随短语（「跟会画画的小宇」「陪今天过生日的小宇」「跟去过滑冰场的表哥」「跟不怕冷的小明」）
      const r24CasesA = [
        '我答应你明天不会去公园或是跟会画画的小宇去滑冰。',
        '我答应你明天不会去公园或是陪会画画的小宇去滑冰。',
        '我答应你明天不会去公园或是带会画画的小宇去滑冰。',
        '我答应你明天不去公园跟今天过生日的小宇去滑冰。',
        '我答应你明天不去公园跟去过滑冰场的表哥去滑冰。',
        '我答应你明天不去公园跟不怕冷的小明去滑冰。',
      ];
      for (let idx = 0; idx < r24CasesA.length; idx += 1) {
        const spoken = r24CasesA[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002410${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r24-p101a-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973240${pad}:1`;
        const fullGen = `${spoken}在家玩拼图吧。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天滑冰吗',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天滑冰',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973240${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-01-A(R24) 「${spoken}」必须撤回错误正向承诺「明天滑冰」`,
        );
      }

      // 32b. P1-01-B(R24): 离合词插入量词/时量词（「和妈妈散个步 / 散会儿步 / 散一会儿步 / 兜个风 / 合个影」）撤回=1
      const r24CasesB = [
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散个步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散会儿步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园散一会儿步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园跟爸爸兜个风。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园合个影。', expected: 1 },
      ];
      for (let idx = 0; idx < r24CasesB.length; idx += 1) {
        const tc = r24CasesB[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002420${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r24-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973242${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973242${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R24) 「${tc.spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 32c. P1-02-B/C(R24): 复合半数偏移（「半小时后」vs「一个半小时后」vs「两个半小时后」、「一天半后」vs「两天半后」）与「一定要交给老师 / 按年级统一放在讲台上」active === 0
      const r24P102Cases = [
        { cText: '半小时后去公园', fact: '半小时后去公园', due: '半小时后', dText: '一个半小时后去公园' },
        { cText: '一个半小时后去公园', fact: '一个半小时后去公园', due: '一个半小时后', dText: '两个半小时后去公园' },
        { cText: '一天半后去公园', fact: '一天半后去公园', due: '一天半后', dText: '两天半后去公园' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画一定要交给老师' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画按年级统一放在讲台上' },
      ];
      for (let idx = 0; idx < r24P102Cases.length; idx += 1) {
        const { cText, fact, due, dText } = r24P102Cases[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: due, source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R24) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R24) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002430${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r24-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小实${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973243${pad}3:1`;
        const tkD = `sn-${sn}-17973243${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: cText, assistantText: '好呀！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973243${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R24) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 33. [Round-25 Codex 审查闭环回归：伴随人物内嵌关系从句投影剥离 + 复合离合词时量词插入 + 小数/零位/多单位相对时长归一化 + 礼貌/提醒词开头名词「画」]
  {
    const { profileStore } = await import('../src/profile-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { stripEmbeddedComitativeRelClauses } = await import('../src/memory-item-store.js');

    // 预校验关系从句投影不误伤裸伴随短语后的宾语从句（如「跟妈妈去买不甜的面包吃」）
    assert.equal(stripEmbeddedComitativeRelClauses('我答应你明天跟不怕冷的小明去滑冰。'), '我答应你明天跟小明去滑冰。');
    assert.equal(stripEmbeddedComitativeRelClauses('我答应你明天跟会画画的小宇去滑冰。'), '我答应你明天跟小宇去滑冰。');
    assert.equal(stripEmbeddedComitativeRelClauses('我答应你明天跟妈妈去买不甜的面包吃。'), '我答应你明天跟妈妈去买不甜的面包吃。');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 33a. P1-01-A(R25): 伴随人物定语从句内部否定词/动作词/时间词绝不污染主句极性或动作词！
      const r25CasesA = [
        {
          spoken: '我答应你明天跟不怕冷的小明去滑冰。',
          promiseContent: '明天滑冰',
          promiseQuote: '我答应你明天跟不怕冷的小明去滑冰',
          expectedRetracted: 0,
        },
        {
          spoken: '我答应你明天跟不怕冷的小明去滑冰。',
          promiseContent: '明天不滑冰',
          promiseQuote: '我答应你明天',
          expectedRetracted: 1,
        },
        {
          spoken: '我答应你明天跟会画画的小宇去滑冰。',
          promiseContent: '明天画画',
          promiseQuote: '我答应你明天',
          expectedRetracted: 1,
        },
        {
          spoken: '我答应你明天跟会画画的小宇去滑冰。',
          promiseContent: '明天滑冰',
          promiseQuote: '我答应你明天跟会画画的小宇去滑冰',
          expectedRetracted: 0,
        },
        {
          spoken: '我答应你明天不跟不怕冷的小明去滑冰。',
          promiseContent: '明天滑冰',
          promiseQuote: '我答应你明天',
          expectedRetracted: 1,
        },
        {
          spoken: '我答应你明天去滑冰。不过明天要跟不怕冷的小明去滑冰。',
          promiseContent: '明天滑冰',
          promiseQuote: '我答应你明天去滑冰',
          expectedRetracted: 0,
        },
      ];
      for (let idx = 0; idx < r25CasesA.length; idx += 1) {
        const tc = r25CasesA[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002510${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r25-p101a-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973251${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天怎么安排',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: tc.promiseContent,
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: tc.promiseQuote,
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973251${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天怎么安排',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expectedRetracted,
          `P1-01-A(R25) spoken=「${tc.spoken}」promise=「${tc.promiseContent}」预期撤回=${tc.expectedRetracted}`,
        );
      }

      // 33b. P1-01-B(R25): 复合离合词时量词插入（「散半个小时步 / 散一个小时步 / 散一小会儿步 / 散半个小时的步」）撤回=1
      const r25CasesB = [
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散半个小时步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散一个小时步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散一小会儿步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散半个小时的步。', expected: 1 },
      ];
      for (let idx = 0; idx < r25CasesB.length; idx += 1) {
        const tc = r25CasesB[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002520${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r25-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973252${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973252${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R25) 「${tc.spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 33c. P1-02-B/C(R25): 小数点/中文点/零位/多单位时长互斥 + 礼貌与提醒指令名词「画」 + 伴随人物关系从句内动词隔离，全链路 active === 0
      const r25P102Cases = [
        { cText: '十五小时后去公园', fact: '十五小时后去公园', due: '十五小时后', dText: '1.5小时后去公园' },
        { cText: '五小时后去公园', fact: '五小时后去公园', due: '五小时后', dText: '一点五小时后去公园' },
        { cText: '五分钟后去公园', fact: '五分钟后去公园', due: '五分钟后', dText: '一百零五分钟后去公园' },
        { cText: '三十分钟后去公园', fact: '三十分钟后去公园', due: '三十分钟后', dText: '一小时三十分钟后去公园' },
        { cText: '三十分钟后去公园', fact: '三十分钟后去公园', due: '三十分钟后', dText: '一小时三十分后去公园' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画请交给老师' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画记得放在讲台上' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画请按年级统一放在讲台上' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画老师会收' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画记得写上名字' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的小宇去滑冰' },
        { cText: '明天去滑冰', fact: '明天去滑冰', due: '明天', dText: '后天跟明天过生日的小明去滑冰' },
      ];
      for (let idx = 0; idx < r25P102Cases.length; idx += 1) {
        const { cText, fact, due, dText } = r25P102Cases[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: due, source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R25) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R25) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002530${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r25-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小辰${idx}`, gender: '男孩' });

        const tkC = `sn-${sn}-17973253${pad}3:1`;
        const tkD = `sn-${sn}-17973253${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: cText, assistantText: '好呀！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973253${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R25) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 34. [Round-26 Codex 审查闭环回归：多人并列+处所状语关系从句 + 概数离合词时量词 + 〇/分秒/混合小数时长 + 跨短逗号停顿名词话题「画」 + 舞台指示零字拦截]
  {
    const { profileStore } = await import('../src/profile-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { assistantPromiseSupportedBySpoken, stripEmbeddedComitativeRelClauses } = await import('../src/memory-item-store.js');

    assert.equal(
      stripEmbeddedComitativeRelClauses('我答应你明天跟不怕冷的小明和小红一起去滑冰。'),
      '我答应你明天跟小明和小红一起去滑冰。',
    );
    assert.equal(
      stripEmbeddedComitativeRelClauses('我答应你明天跟会画画的小宇在冰场滑冰。'),
      '我答应你明天跟小宇在冰场滑冰。',
    );
    assert.equal(
      stripEmbeddedComitativeRelClauses('我答应你明天跟小明和不怕冷的小红去滑冰。'),
      '我答应你明天跟小明和小红去滑冰。',
    );
    // 舞台指示包裹的全括号输出不得被当作实播承诺支撑
    assert.equal(
      assistantPromiseSupportedBySpoken('明天去滑冰', '我答应你明天去滑冰', '明天', '【我答应你明天去滑冰】'),
      false,
    );

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 34a. P1-01-A(R26): 多人并列（「跟不怕冷的小明和小红一起去滑冰」）与介词处所状语（「跟会画画的小宇在冰场滑冰」）
      const r26CasesA = [
        {
          spoken: '我答应你明天跟不怕冷的小明和小红一起去滑冰。',
          promiseContent: '明天滑冰',
          promiseQuote: '我答应你明天跟不怕冷的小明和小红一起去滑冰',
          expectedRetracted: 0,
        },
        {
          spoken: '我答应你明天跟不怕冷的小明和小红一起去滑冰。',
          promiseContent: '明天不滑冰',
          promiseQuote: '我答应你明天',
          expectedRetracted: 1,
        },
        {
          spoken: '我答应你明天跟会画画的小宇在冰场滑冰。',
          promiseContent: '明天画画',
          promiseQuote: '我答应你明天',
          expectedRetracted: 1,
        },
        {
          spoken: '我答应你明天跟会画画的小宇在冰场滑冰。',
          promiseContent: '明天滑冰',
          promiseQuote: '我答应你明天跟会画画的小宇在冰场滑冰',
          expectedRetracted: 0,
        },
        {
          spoken: '我答应你明天跟不怕冷的小明不去滑冰。',
          promiseContent: '明天滑冰',
          promiseQuote: '我答应你明天',
          expectedRetracted: 1,
        },
      ];
      for (let idx = 0; idx < r26CasesA.length; idx += 1) {
        const tc = r26CasesA[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002610${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r26-p101a-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973261${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '明天怎么安排',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: tc.promiseContent,
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: tc.promiseQuote,
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973261${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天怎么安排',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expectedRetracted,
          `P1-01-A(R26) spoken=「${tc.spoken}」promise=「${tc.promiseContent}」预期撤回=${tc.expectedRetracted}`,
        );
      }

      // 34b. P1-01-B(R26): 口语概数时量词离合词（「散十来分钟的步 / 散个十来分钟的步 / 散个把小时的步」）撤回=1
      const r26CasesB = [
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散十来分钟的步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散个十来分钟的步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散个把小时的步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散十多分钟的步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散一个半小时的步。', expected: 1 },
      ];
      for (let idx = 0; idx < r26CasesB.length; idx += 1) {
        const tc = r26CasesB[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002620${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r26-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973262${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973262${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          tc.expected,
          `P1-01-B(R26) 「${tc.spoken}」预期撤回=${tc.expected}`,
        );
      }

      // 34c. P1-02-B/C(R26): 一百〇五 vs 一百五十、一分三十秒 vs 三十秒、1点5小时 vs 五小时 + 跨逗号停顿/无趋向补语名词「画」全链路 active === 0
      const r26P102Cases = [
        { cText: '一百五十分钟后去公园', fact: '一百五十分钟后去公园', due: '一百五十分钟后', dText: '一百〇五分钟后去公园' },
        { cText: '三十秒后去公园', fact: '三十秒后去公园', due: '三十秒后', dText: '一分三十秒后去公园' },
        { cText: '五小时后去公园', fact: '五小时后去公园', due: '五小时后', dText: '1点5小时后去公园' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，老师会收' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，记得写上名字' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画让老师收' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画注意写名字' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的小宇在冰场滑冰' },
      ];
      for (let idx = 0; idx < r26P102Cases.length; idx += 1) {
        const { cText, fact, due, dText } = r26P102Cases[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: due, source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R26) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R26) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002630${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r26-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小曜${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973263${pad}3:1`;
        const tkD = `sn-${sn}-17973263${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: cText, assistantText: '好呀！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973263${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R26) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }

      // 正向保护校验：「明天把太阳画在纸上」「明天先画，老师会收」中的动词「画」保持可绑定
      for (const posText of ['明天把太阳画在纸上', '明天先画，老师会收']) {
        const posItems: Array<{ type: 'event'; content: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: posText.startsWith('明天把太阳') ? '明天把太阳画在纸上' : '明天先画画', source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, posItems, [{ id: 'POS', role: 'user', content: posText }]);
        assert.equal(posItems[0]!.source_msg_id, 'POS', `正向动词「画」保护：「${posText}」应正常绑定`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 35. [Round-27 Codex 审查闭环回归：领属「的」处所状语 + 省略「钟」离合词 + 独立 due_text 时间互斥/十万/百把 + 直接处置名词「画」 + 混合正文舞台指示 + 普通轮重试零代次防抢占吐槽]
  {
    const { profileStore } = await import('../src/profile-store.js');
    const { attachSourceIds, extractAndPersist, parseEpisodic } = await import('../src/memory-extractor.js');
    const { assistantPromiseSupportedBySpoken, parseClauseTimeScope, stripEmbeddedComitativeRelClauses, userPromiseSupportedByText } =
      await import('../src/memory-item-store.js');
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');

    // 预校验带「的」处所状语投影与百把/十万时间解析
    assert.equal(
      stripEmbeddedComitativeRelClauses('明天跟会画画的小宇在学校的操场跑步'),
      '明天跟小宇在学校的操场跑步',
    );
    assert.equal(
      stripEmbeddedComitativeRelClauses('明天跟会画画的小宇在公园的湖边散步'),
      '明天跟小宇在公园的湖边散步',
    );
    assert.equal(parseClauseTimeScope('十万秒后').days.has('rel:+s:100000'), true);
    assert.equal(parseClauseTimeScope('十一万秒后').days.has('rel:+s:110000'), true);
    assert.equal(parseClauseTimeScope('百把分钟后').days.size > 0, true);

    // 35a. P1-02-B 独立 due_text 严禁借子串包含穿透时间互斥（xiaoke 与 child 双角色 + parseEpisodic）
    for (const [fullUtt, badDue, goodDue] of [
      ['我答应你一分三十秒后滑冰。', '三十秒后', '一分三十秒后'],
      ['我答应你1点5小时后滑冰。', '5小时后', '1点5小时后'],
      ['我答应你一点五小时后滑冰。', '五小时后', '一点五小时后'],
      ['我答应你十五分钟后滑冰。', '五分钟后', '十五分钟后'],
    ] as const) {
      assert.equal(assistantPromiseSupportedBySpoken('滑冰', fullUtt.slice(0, -1), badDue, fullUtt), false, `xiaoke badDue=${badDue}`);
      assert.equal(assistantPromiseSupportedBySpoken('滑冰', fullUtt.slice(0, -1), goodDue, fullUtt), true, `xiaoke goodDue=${goodDue}`);
      const childUtt = fullUtt.replace('我答应你', '我答应');
      assert.equal(userPromiseSupportedByText('滑冰', childUtt.slice(0, -1), badDue, childUtt), false, `child badDue=${badDue}`);
      assert.equal(userPromiseSupportedByText('滑冰', childUtt.slice(0, -1), goodDue, childUtt), true, `child goodDue=${goodDue}`);
      const epBad = parseEpisodic(
        JSON.stringify({
          promises: [{ by: 'xiaoke', content: '滑冰', evidence: fullUtt.slice(0, -1), due_text: badDue }],
        }),
        [{ role: 'assistant', content: fullUtt, id: 'm1' }],
        { sessionId: 'rtc', activePromises: [] },
      );
      assert.equal(epBad, null, `parseEpisodic 必须拒绝错误子串 due_text=${badDue}`);
    }

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 35b. P1-01-B(R27): 口语省略「钟」离合词（「散十来分的步 / 散个十来分的步」）撤回=1
      const r27CasesB = [
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散十来分的步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园和妈妈散个十来分的步。', expected: 1 },
      ];
      for (let idx = 0; idx < r27CasesB.length; idx += 1) {
        const tc = r27CasesB[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002710${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r27-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973271${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973271${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(((await res.json()) as { retractedMemory: number }).retractedMemory, tc.expected);
      }

      // 35c. P1-01-A / P1-02-B / P1-02-C(R27): 飞行期撤回 C 轮后 D 轮严禁错绑（active === 0）
      const r27P102Cases = [
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的小宇在学校的操场跑步' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的小宇在学校的冰场滑冰' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的小宇在公园的湖边散步' },
        { cText: '十一万秒后去公园', fact: '十一万秒后去公园', due: '十一万秒后', dText: '十万秒后去公园' },
        { cText: '五分钟后去公园', fact: '五分钟后去公园', due: '五分钟后', dText: '百把分钟后去公园' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，放讲台上' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画放讲台上' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，放在讲台上' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，交给老师' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，署名' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，写上名字' },
      ];
      for (let idx = 0; idx < r27P102Cases.length; idx += 1) {
        const { cText, fact, due, dText } = r27P102Cases[idx]!;
        const checkItems: Array<{ type: 'event' | 'concern'; content: string; due_text?: string; source_role: 'user'; session_id: string; source_msg_id?: string }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: due, source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R27) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R27) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002720${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r27-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小澈${idx}`, gender: '男孩' });

        const tkC = `sn-${sn}-17973272${pad}3:1`;
        const tkD = `sn-${sn}-17973272${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkC, userText: cText, assistantText: '好呀！' });
        const pD = conversationStore.persistTurnByKey({ accountId: acct, sessionId: 'rtc', turnKey: tkD, userText: dText, assistantText: '收到啦！' });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973272${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R27) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }

      // 35d. P1-03(R27): 混合正文+舞台指示「今天先休息吧。【我答应你明天去滑冰】」在普通轮与投机轮均落库净 spoken_text 并保留完整 generated_text！
      const snStage = 'BJP00399990000273001';
      const acctStage = `device-${snStage}`;
      deviceRegistryStore.add(snStage, 'r27-p103-mixed-stage');
      deviceRegistryStore.setAccountId(snStage, acctStage);
      profileStore.upsertBasics(acctStage, { nickname: '小舞台', gender: '女孩' });

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            'data: {"choices":[{"delta":{"content":"今天先休息吧。【我答应你明天去滑冰】"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [{ by: 'xiaoke', content: '明天去滑冰', due_text: '明天', evidence: '我答应你明天去滑冰' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const tkStageNorm = `sn-${snStage}-1797327301:1`;
      const rStageNorm = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${snStage}-1797327301`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tkStageNorm },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去滑冰吗' }], stream: true }),
        },
      );
      assert.equal(rStageNorm.status, 200);
      await rStageNorm.text();
      await new Promise((r) => setTimeout(r, 40));

      const tkStageSpec = `sn-${snStage}-1797327302:1`;
      const rStageSpec = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${snStage}-1797327302`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkStageSpec,
            user_text: '后天呢',
            assistant_text: '今天先休息吧。',
            generated_text: '今天先休息吧。【我答应你明天去滑冰】',
            history: [],
          }),
        },
      );
      assert.equal(rStageSpec.status, 200);
      await new Promise((r) => setTimeout(r, 40));

      const stageHist = conversationStore.list({ accountId: acctStage, limit: 10 });
      const asstMsgs = stageHist.filter((m) => m.role === 'assistant');
      assert.equal(asstMsgs.length, 2);
      for (const m of asstMsgs) {
        assert.equal(m.text, '今天先休息吧。', 'P1-03(R27): 历史正文必须剥离舞台指示');
        assert.equal(m.generated_text, '今天先休息吧。【我答应你明天去滑冰】', 'P1-03(R27): generated_text 必须保留完整原始输出');
      }
      assert.equal(memoryItemStore.listActivePromises(acctStage).length, 0, 'P1-03(R27): 舞台指示内部伪承诺绝不得落库');

      // 35e. P1-04(R27): 已按 feedback-gen=0 完成的普通轮重试时，严禁抢占新开启的 armFeedback 开关或误删已有正常对话历史！
      const snRetry = 'BJP00399990000274001';
      const acctRetry = `device-${snRetry}`;
      deviceRegistryStore.add(snRetry, 'r27-p104-zero-gen-retry');
      deviceRegistryStore.setAccountId(snRetry, acctRetry);
      profileStore.upsertBasics(acctRetry, { nickname: '小稳', gender: '男孩' });

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            'data: {"choices":[{"delta":{"content":"明天我们可以一起看绘本呀。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const tkRetry = `sn-${snRetry}-1797327401:1`;
      const chatUrl = `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${snRetry}-1797327401`;
      const chatInit = {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tkRetry },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天做什么呢' }], stream: true }),
      };

      const firstChat = await app.request(chatUrl, chatInit);
      assert.equal(firstChat.status, 200);
      assert.equal(firstChat.headers.get('x-xiaoke-feedback-gen'), '0');
      await firstChat.text();
      assert.equal(conversationStore.list({ accountId: acctRetry, limit: 10 }).length, 2);

      const newArmGen = armFeedback(acctRetry);
      assert.ok(newArmGen > 0);

      const retryChat = await app.request(chatUrl, chatInit);
      assert.equal(retryChat.status, 200);
      assert.equal(retryChat.headers.get('x-xiaoke-feedback-gen'), '0', 'P1-04(R27): 同 turn_key 重试必须恢复首次零代次决策');
      await retryChat.text();

      assert.equal(conversationStore.list({ accountId: acctRetry, limit: 10 }).length, 2, 'P1-04(R27): 已有 2 条正常对话严禁被重试误删');
      assert.equal(feedbackStore.list(acctRetry).length, 0, 'P1-04(R27): 普通轮重试严禁误写入吐槽表');
      assert.equal(peekFeedbackArmGen(acctRetry), newArmGen, 'P1-04(R27): 新开启的吐槽开关必须完好保留给真正的下一轮');
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 36. [Round-28 Codex 审查闭环回归：投机零代次结算后重放防抢占/防删历史 + 舞台指示内部句号&投机括号原文保留 + 省略钟/无后字 due_text 防穿透 + 伴随从句开放主谓词投影 + 「散上...的步」 + 方位后缀&正向动词「画放在桌上的苹果」]
  {
    const { profileStore } = await import('../src/profile-store.js');
    const { attachSourceIds, extractAndPersist, parseEpisodic } = await import('../src/memory-extractor.js');
    const {
      assistantPromiseSupportedBySpoken,
      extractActionVerbsFromText,
      parseClauseTimeScope,
      stripEmbeddedComitativeRelClauses,
      userPromiseSupportedByText,
    } = await import('../src/memory-item-store.js');
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');

    // 预校验：伴随人物从句后接未封闭新动词与正向动词「画放在桌上的苹果」
    assert.equal(
      stripEmbeddedComitativeRelClauses('明天跟会画画的小宇在学校的操场碰面'),
      '明天跟小宇在学校的操场碰面',
    );
    assert.equal(
      stripEmbeddedComitativeRelClauses('明天跟会画画的小宇在学校的操场寒暄'),
      '明天跟小宇在学校的操场寒暄',
    );
    assert.equal(extractActionVerbsFromText('明天画放在桌上的苹果').includes('画'), true);
    assert.equal(extractActionVerbsFromText('明天画放桌上的苹果').includes('画'), true);
    assert.equal(parseClauseTimeScope('五分后').days.has('rel:+s:300'), true);
    assert.equal(parseClauseTimeScope('十五分后').days.has('rel:+s:900'), true);
    assert.equal(parseClauseTimeScope('一小时五分后').days.has('rel:+s:3900'), true);

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 36a. P1-04(R28): 投机预热零代次结算后（spec-r27-1 -> turn_key=T 落库 2 条正常历史），新开启 armFeedback(G2)，
      //      随后重放投机 /v1/chat/completions + /v1/internal/speculative-persist（含同 spec_req_id、新 spec_req_id、伪造 feedback_gen=G2、两步合成键升级）均绝不抢走 G2，绝不删除 T 的 2 条正常历史！
      const snSpecReplay = 'BJP00399990000281001';
      const acctSpecReplay = `device-${snSpecReplay}`;
      deviceRegistryStore.add(snSpecReplay, 'r28-p104-spec-zero-replay');
      deviceRegistryStore.setAccountId(snSpecReplay, acctSpecReplay);
      profileStore.upsertBasics(acctSpecReplay, { nickname: '小固', gender: '男孩' });

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            'data: {"choices":[{"delta":{"content":"好的，我们继续讲刚才的故事吧。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const specRoom = `sn-${snSpecReplay}-1797328101`;
      const tkSpecT = `${specRoom}:1`;
      const specId1 = 'spec-r27-1';

      // Step 1: 投机 /v1/chat/completions -> x-xiaoke-feedback-gen = 0
      const specWarm1 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${specRoom}`,
        {
          method: 'POST',
          headers: {
            ...AUTH_HEADERS,
            'x-xiaoke-speculative': '1',
            'x-xiaoke-spec-id': specId1,
          },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '继续' }], stream: true }),
        },
      );
      assert.equal(specWarm1.status, 200);
      assert.equal(specWarm1.headers.get('x-xiaoke-feedback-gen'), '0');
      await specWarm1.text();

      // Step 2: 投机命中结算 /v1/internal/speculative-persist -> 正常落库 2 条消息
      const specSettle1 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${specRoom}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkSpecT,
            spec_req_id: specId1,
            user_text: '继续',
            assistant_text: '好的，我们继续讲刚才的故事吧。',
            history: [],
          }),
        },
      );
      assert.equal(specSettle1.status, 200);
      const settleJson1 = (await specSettle1.json()) as { persisted: boolean; memory_excluded: boolean };
      assert.equal(settleJson1.persisted, true);
      assert.equal(settleJson1.memory_excluded, false);
      assert.equal(conversationStore.list({ accountId: acctSpecReplay, limit: 10 }).length, 2);

      // Step 3: 家长新开启下一轮吐槽开关 G2
      const g2 = armFeedback(acctSpecReplay);
      assert.ok(g2 > 0);

      // Step 4A: 原样重放相同 spec-r27-1 的投机 /v1/chat/completions + /v1/internal/speculative-persist
      const specWarmReplay = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${specRoom}`,
        {
          method: 'POST',
          headers: {
            ...AUTH_HEADERS,
            'x-xiaoke-speculative': '1',
            'x-xiaoke-spec-id': specId1,
          },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '继续' }], stream: true }),
        },
      );
      assert.equal(specWarmReplay.status, 200);
      assert.equal(specWarmReplay.headers.get('x-xiaoke-feedback-gen'), '0', 'P1-04(R28): 同 spec_req_id 投机重放必须固定返回 gen=0');
      await specWarmReplay.text();

      const specSettleReplay = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${specRoom}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkSpecT,
            spec_req_id: specId1,
            user_text: '继续',
            assistant_text: '好的，我们继续讲刚才的故事吧。',
            history: [],
          }),
        },
      );
      assert.equal(specSettleReplay.status, 200);
      const replayJson = (await specSettleReplay.json()) as { memory_excluded: boolean; reason?: string };
      assert.equal(replayJson.memory_excluded, false);
      assert.notEqual(replayJson.reason, 'feedback');

      // Step 4B: 即使伪造 feedback_gen=G2 重放到已零代次落库的 turn_key=T，也必须拒绝抢占！
      const forgedSettle = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${specRoom}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkSpecT,
            spec_req_id: 'spec-r27-forged',
            feedback_gen: g2,
            user_text: '继续',
            assistant_text: '好的，我们继续讲刚才的故事吧。',
            history: [],
          }),
        },
      );
      assert.equal(forgedSettle.status, 200);
      const forgedJson = (await forgedSettle.json()) as { memory_excluded: boolean; reason?: string };
      assert.equal(forgedJson.memory_excluded, false);

      assert.equal(
        conversationStore.list({ accountId: acctSpecReplay, limit: 10 }).length,
        2,
        'P1-04(R28): 已落库的 2 条正常历史消息严禁被投机重放误删',
      );
      assert.equal(feedbackStore.list(acctSpecReplay).length, 0, 'P1-04(R28): 投机重放严禁误写入吐槽表');
      assert.equal(peekFeedbackArmGen(acctSpecReplay), g2, 'P1-04(R28): G2 必须完好保留给真正的下一轮吐槽');

      // 36b. P1-03(R28): 舞台指示内含句号「今天先休息吧。【我答应你明天去滑冰。】」及投机流式圆括号「今天先休息吧。（我答应你明天去滑冰）」
      //      均落库干净正文 m.text === '今天先休息吧。'，同时 m.generated_text 完整保留带括号原始生成全文，且零伪承诺落库！
      const snStage28 = 'BJP00399990000282001';
      const acctStage28 = `device-${snStage28}`;
      deviceRegistryStore.add(snStage28, 'r28-p103-stage-punct-paren');
      deviceRegistryStore.setAccountId(snStage28, acctStage28);
      profileStore.upsertBasics(acctStage28, { nickname: '小幕', gender: '女孩' });

      let nextStreamReply = '今天先休息吧。【我答应你明天去滑冰。】';
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(nextStreamReply)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [{ by: 'xiaoke', content: '明天去滑冰', due_text: '明天', evidence: '我答应你明天去滑冰' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      // Case 1: 普通流式带句号方括号【我答应你明天去滑冰。】
      const tkStageBracket = `sn-${snStage28}-1797328201:1`;
      const rStageBracket = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${snStage28}-1797328201`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tkStageBracket },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去滑冰吗' }], stream: true }),
        },
      );
      assert.equal(rStageBracket.status, 200);
      await rStageBracket.text();
      await new Promise((r) => setTimeout(r, 40));

      // Case 2: 投机流式圆括号（我答应你明天去滑冰）——SSE 线已被 parenFilter 剥成「今天先休息吧。」，Worker 回传 generated_text 亦为剥后文本，服务端必须从 spec 缓存恢复完整原文！
      nextStreamReply = '今天先休息吧。（我答应你明天去滑冰）';
      const specParenId = 'spec-r28-paren-1';
      const tkStageParen = `sn-${snStage28}-1797328202:1`;
      const rSpecParenChat = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=sn-${snStage28}-1797328202`,
        {
          method: 'POST',
          headers: {
            ...AUTH_HEADERS,
            'x-xiaoke-speculative': '1',
            'x-xiaoke-spec-id': specParenId,
          },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '那后天呢' }], stream: true }),
        },
      );
      assert.equal(rSpecParenChat.status, 200);
      const sseTextParen = await rSpecParenChat.text();
      assert.equal(sseTextParen.includes('我答应你明天去滑冰'), false, '投机 SSE 流上圆括号旁白已被 parenFilter 实时过滤');

      const rSpecParenSettle = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=sn-${snStage28}-1797328202`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkStageParen,
            spec_req_id: specParenId,
            user_text: '那后天呢',
            assistant_text: '今天先休息吧。',
            generated_text: '今天先休息吧。',
            history: [],
          }),
        },
      );
      assert.equal(rSpecParenSettle.status, 200);
      await new Promise((r) => setTimeout(r, 40));

      const stageHist28 = conversationStore.list({ accountId: acctStage28, limit: 10 });
      const rowBracket = stageHist28.find((m) => m.role === 'assistant' && m.turn_key === tkStageBracket);
      const rowParen = stageHist28.find((m) => m.role === 'assistant' && m.turn_key === tkStageParen);
      assert.ok(rowBracket && rowParen);
      assert.equal(rowBracket.text, '今天先休息吧。');
      assert.equal(rowBracket.generated_text, '今天先休息吧。【我答应你明天去滑冰。】');
      assert.equal(rowParen.text, '今天先休息吧。');
      assert.equal(rowParen.generated_text, '今天先休息吧。（我答应你明天去滑冰）');
      assert.equal(memoryItemStore.listActivePromises(acctStage28).length, 0, 'P1-03(R28): 舞台指示内部伪承诺绝不得落库');

      // 36c. P1-02-B(R28): 省略「钟」与不带「后」的独立 due_text 严禁借子串穿透（xiaoke & child 双角色 + extractAndPersist 真实落库校验）
      const r28DueCases = [
        ['我答应你一小时五分后滑冰。', '五分后', '一小时五分后'],
        ['我答应你十五分后滑冰。', '五分后', '十五分后'],
        ['我答应你十五分钟后滑冰。', '五分钟', '十五分钟'],
      ] as const;
      for (let idx = 0; idx < r28DueCases.length; idx += 1) {
        const [fullUtt, badDue, goodDue] = r28DueCases[idx]!;
        assert.equal(
          assistantPromiseSupportedBySpoken('滑冰', fullUtt.slice(0, -1), badDue, fullUtt),
          false,
          `P1-02-B(R28) xiaoke full=${fullUtt} badDue=${badDue}`,
        );
        assert.equal(
          assistantPromiseSupportedBySpoken('滑冰', fullUtt.slice(0, -1), goodDue, fullUtt),
          true,
          `P1-02-B(R28) xiaoke full=${fullUtt} goodDue=${goodDue}`,
        );
        const childUtt = fullUtt.replace('我答应你', '我答应');
        assert.equal(
          userPromiseSupportedByText('滑冰', childUtt.slice(0, -1), badDue, childUtt),
          false,
          `P1-02-B(R28) child full=${childUtt} badDue=${badDue}`,
        );
        assert.equal(
          userPromiseSupportedByText('滑冰', childUtt.slice(0, -1), goodDue, childUtt),
          true,
          `P1-02-B(R28) child full=${childUtt} goodDue=${goodDue}`,
        );
        assert.equal(
          parseEpisodic(
            JSON.stringify({
              promises: [{ by: 'xiaoke', content: '滑冰', evidence: fullUtt.slice(0, -1), due_text: badDue }],
            }),
            [{ role: 'assistant', content: fullUtt, id: 'm-xk' }],
            { sessionId: 'rtc', activePromises: [] },
          ),
          null,
        );

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002830${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r28-p102b-due-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小准${idx}`, gender: '男孩' });
        const pTurn = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: `sn-${sn}-17973283${pad}:1`,
          userText: childUtt,
          assistantText: fullUtt,
        });
        globalThis.fetch = (async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      promises: [
                        { by: 'xiaoke', content: '滑冰', evidence: fullUtt.slice(0, -1), due_text: badDue },
                        { by: 'child', content: '滑冰', evidence: childUtt.slice(0, -1), due_text: badDue },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch;
        await extractAndPersist(
          acct,
          [
            { role: 'user', content: childUtt, id: pTurn.userMsgId },
            { role: 'assistant', content: fullUtt, id: pTurn.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        assert.equal(
          memoryItemStore.listActivePromises(acct).length,
          0,
          `P1-02-B(R28) extractAndPersist 必须 0 落库错误子串 due_text=${badDue}（${fullUtt}）`,
        );
      }

      // 36d. P1-01-B(R28): 离合词插入时态助词「上」（「散上十来分的步 / 散上半小时的步」）逆转撤回 = 1
      const r28CasesB = [
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园散上十来分的步。', expected: 1 },
        { spoken: '我答应你明天不去公园。不对，明天还是要去公园散上半小时的步。', expected: 1 },
      ];
      for (let idx = 0; idx < r28CasesB.length; idx += 1) {
        const tc = r28CasesB[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002840${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r28-p101b-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973284${pad}:1`;
        const fullGen = `${tc.spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去公园',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973284${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去公园',
              spoken_text: tc.spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(((await res.json()) as { retractedMemory: number }).retractedMemory, tc.expected);
      }

      // 36e. P1-01-A & P1-02-C(R28): 飞行期撤回 C=「明天画画」后，D 轮伴随从句「在学校的操场碰面/叙旧」与方位/签名处置「放讲台下/放讲台下面/签名」均 active === 0；
      //      同时正向真动词「明天画放在桌上的苹果」必须正常绑定保留（绝不被误掩码为名词）！
      const r28FlightCases = [
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的小宇在学校的操场碰面' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的小宇在学校的操场叙旧' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，放讲台下' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，放讲台下面' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，签名' },
      ];
      for (let idx = 0; idx < r28FlightCases.length; idx += 1) {
        const { cText, fact, due, dText } = r28FlightCases[idx]!;
        const checkItems: Array<{
          type: 'event' | 'concern';
          content: string;
          due_text?: string;
          source_role: 'user';
          session_id: string;
          source_msg_id?: string;
        }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: due, source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `P1-02(R28) event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `P1-02(R28) concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002850${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r28-p102-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小澄${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973285${pad}3:1`;
        const tkD = `sn-${sn}-17973285${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkC,
          userText: cText,
          assistantText: '好呀！',
        });
        const pD = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkD,
          userText: dText,
          assistantText: '收到啦！',
        });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973285${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-02(R28) fact=「${fact}」D=「${dText}」预期 active=0，实际=${active.length}`);
      }

      // 正向真动词保护：「明天画放在桌上的苹果」中的「画」为真动作动词，必须成功绑定 source_msg_id === 'POS'！
      const posItems: Array<{
        type: 'event' | 'concern';
        content: string;
        due_text?: string;
        source_role: 'user';
        session_id: string;
        source_msg_id?: string;
      }> = [
        { type: 'event', content: '明天画苹果', source_role: 'user', session_id: 'rtc' },
        { type: 'concern', content: '明天画放在桌上的苹果', due_text: '明天', source_role: 'user', session_id: 'rtc' },
      ];
      attachSourceIds(ACCOUNT, posItems, [{ id: 'POS', role: 'user', content: '明天画放在桌上的苹果' }]);
      assert.equal(posItems[0]!.source_msg_id, 'POS', '正向真动词「明天画放在桌上的苹果」必须支持「明天画苹果」');
      assert.equal(posItems[1]!.source_msg_id, 'POS', '正向真动词「明天画放在桌上的苹果」必须支持原句事实绑定');
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 37. [Round-29 Codex 终审闭环回归：省略 turn_key 重放防抢占/幂等 + 单事务零代次决策故障回滚 + 先截断后完成回填&同 ID 异文防串写 + 复合「又」/钟点/分数边界 + 开放人名/指代人称 + 离合词修饰语/距离秒数 + 签名扩展处置]
  {
    const { DatabaseSync } = await import('node:sqlite');
    const { profileStore } = await import('../src/profile-store.js');
    const { attachSourceIds, extractAndPersist, parseEpisodic } = await import('../src/memory-extractor.js');
    const {
      assistantPromiseSupportedBySpoken,
      extractActionVerbsFromText,
      parseClauseTimeScope,
      stripEmbeddedComitativeRelClauses,
      userPromiseSupportedByText,
    } = await import('../src/memory-item-store.js');
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');

    // 预校验：分数零误判、开放姓名/指代人物投影、正向画画保护
    assert.equal(parseClauseTimeScope('考了九十五分后').days.size, 0, 'P1-04(R29): 分数「考了九十五分后」绝不可解析为时长');
    assert.equal(parseClauseTimeScope('考了95分后').days.size, 0, 'P1-04(R29): 分数「考了95分后」绝不可解析为时长');
    assert.equal(parseClauseTimeScope('拿了100分后').days.size, 0, 'P1-04(R29): 分数「拿了100分后」绝不可解析为时长');
    assert.equal(parseClauseTimeScope('一小时又五分后').days.has('rel:+s:3900'), true);
    assert.equal(parseClauseTimeScope('一个小时又五分钟后').days.has('rel:+s:3900'), true);
    assert.equal(
      stripEmbeddedComitativeRelClauses('明天跟会画画的子涵在学校的操场碰面'),
      '明天跟子涵在学校的操场碰面',
    );
    assert.equal(
      stripEmbeddedComitativeRelClauses('明天跟会画画的那个小男孩在学校的操场碰面'),
      '明天跟那个小男孩在学校的操场碰面',
    );
    assert.equal(extractActionVerbsFromText('明天画放在桌上的苹果').includes('画'), true);
    assert.equal(extractActionVerbsFromText('明天画右下角的苹果').includes('画'), true);

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';
    try {
      // 37a. P1-01(R29): 省略 turn_key 重放（无论显式传入新开启的 G2，还是连续省略 turn_key 重放多次）严禁抢占 G2，严禁产生重复历史消息（2 条恒为 2 条）！
      const snNoTk = 'BJP00399990000291001';
      const acctNoTk = `device-${snNoTk}`;
      deviceRegistryStore.add(snNoTk, 'r29-p101-omit-tk-replay');
      deviceRegistryStore.setAccountId(snNoTk, acctNoTk);
      profileStore.upsertBasics(acctNoTk, { nickname: '小恒', gender: '男孩' });

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            'data: {"choices":[{"delta":{"content":"好的，故事继续往下讲。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const roomNoTk = `sn-${snNoTk}-1797329101`;
      const tkNoTk = `${roomNoTk}:1`;
      const specNoTk = 'spec-r29-omit-tk-1';

      const warmNoTk = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${roomNoTk}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': specNoTk },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '继续' }], stream: true }),
        },
      );
      assert.equal(warmNoTk.status, 200);
      assert.equal(warmNoTk.headers.get('x-xiaoke-feedback-gen'), '0');
      await warmNoTk.text();

      const settleWithTk = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${roomNoTk}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkNoTk,
            spec_req_id: specNoTk,
            user_text: '继续',
            assistant_text: '好的，故事继续往下讲。',
            history: [],
          }),
        },
      );
      assert.equal(settleWithTk.status, 200);
      assert.equal(conversationStore.list({ accountId: acctNoTk, limit: 20 }).length, 2);

      const g2NoTk = armFeedback(acctNoTk);
      assert.ok(g2NoTk > 0);

      // 重放：保留 spec_req_id=S，省略 turn_key，显式伪造传入 G2 -> 必须拒绝抢占！
      const replayOmitTkForgedG2 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${roomNoTk}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            spec_req_id: specNoTk,
            feedback_gen: g2NoTk,
            user_text: '继续',
            assistant_text: '好的，故事继续往下讲。',
            history: [],
          }),
        },
      );
      assert.equal(replayOmitTkForgedG2.status, 200);
      const replayForgedJson = (await replayOmitTkForgedG2.json()) as { reason?: string; memory_excluded: boolean };
      assert.notEqual(replayForgedJson.reason, 'feedback', 'P1-01(R29): 省略 turn_key + 显式 G2 严禁抢占新开关');
      assert.equal(replayForgedJson.memory_excluded, false);
      assert.equal(peekFeedbackArmGen(acctNoTk), g2NoTk, 'P1-01(R29): G2 必须完好保留');
      assert.equal(feedbackStore.list(acctNoTk).length, 0, 'P1-01(R29): 吐槽表必须保持 0 条');

      // 连续两次不传 G2、仅省略 turn_key 重放 -> 正常历史必须恒为 2 条（绝不涨到 6 条）！
      for (let r = 0; r < 2; r += 1) {
        const rep = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${roomNoTk}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              spec_req_id: specNoTk,
              user_text: '继续',
              assistant_text: '好的，故事继续往下讲。',
              history: [],
            }),
          },
        );
        assert.equal(rep.status, 200);
      }
      assert.equal(
        conversationStore.list({ accountId: acctNoTk, limit: 20 }).length,
        2,
        'P1-01(R29): 省略 turn_key 连续重放后正常历史必须恒为 2 条',
      );

      // 37b. P1-02(R29): 正常消息、轮次状态与零代次决策同事务原子提交（触发器注入 feedback_turn_decision 写入失败时整事务回滚 0 残留）！
      const snTx = 'BJP00399990000292001';
      const acctTx = `device-${snTx}`;
      deviceRegistryStore.add(snTx, 'r29-p102-atomic-tx');
      deviceRegistryStore.setAccountId(snTx, acctTx);
      profileStore.upsertBasics(acctTx, { nickname: '小原', gender: '女孩' });

      const roomTx = `sn-${snTx}-1797329201`;
      const tkTx = `${roomTx}:1`;
      const specTx = 'spec-r29-tx-1';

      const trigDb = new DatabaseSync(process.env.CONVERSATION_DB_PATH!);
      trigDb.exec(`
        CREATE TRIGGER fail_fb_turn_dec_r29
        BEFORE INSERT ON feedback_turn_decision
        WHEN NEW.account_id = '${acctTx}'
        BEGIN
          SELECT RAISE(ABORT, 'simulated feedback_turn_decision failure');
        END;
      `);
      try {
        const failedSettle = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${roomTx}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tkTx,
              spec_req_id: specTx,
              user_text: '讲个笑话',
              assistant_text: '小企鹅摔了一跤变成了冰墩墩。',
              history: [],
            }),
          },
        );
        assert.equal(failedSettle.status, 500, 'P1-02(R29): 零代次决策写入失败必须返回 500');
        assert.equal(
          conversationStore.list({ accountId: acctTx, limit: 10 }).length,
          0,
          'P1-02(R29): 零代次决策写入失败时整事务必须原子回滚，严禁提前提交孤儿正常历史',
        );
      } finally {
        trigDb.exec('DROP TRIGGER IF EXISTS fail_fb_turn_dec_r29;');
        trigDb.close();
      }

      // 恢复数据库后重试正常落库，再开启 G2 并用新 spec_req_id 重放原 T -> 历史 2 条完好，G2 不被抢占！
      const okSettle = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${roomTx}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkTx,
            spec_req_id: specTx,
            user_text: '讲个笑话',
            assistant_text: '小企鹅摔了一跤变成了冰墩墩。',
            history: [],
          }),
        },
      );
      assert.equal(okSettle.status, 200);
      assert.equal(conversationStore.list({ accountId: acctTx, limit: 10 }).length, 2);

      const g2Tx = armFeedback(acctTx);
      const warmNewSpec = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${roomTx}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': 'spec-r29-tx-2' },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '讲个笑话' }], stream: true }),
        },
      );
      await warmNewSpec.text();

      const replayTx = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${roomTx}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkTx,
            spec_req_id: 'spec-r29-tx-2',
            user_text: '讲个笑话',
            assistant_text: '小企鹅摔了一跤变成了冰墩墩。',
            history: [],
          }),
        },
      );
      assert.equal(replayTx.status, 200);
      assert.equal(conversationStore.list({ accountId: acctTx, limit: 10 }).length, 2, 'P1-02(R29): 2 条正常历史严禁被删');
      assert.equal(peekFeedbackArmGen(acctTx), g2Tx, 'P1-02(R29): G2 必须保留');
      assert.equal(feedbackStore.list(acctTx).length, 0);

      // 37c. P1-03(R29): 反例 A（先截断 spoken-truncate，后流式释放舞台指示尾巴与 [DONE] 自动回填完整原文）
      //      + 反例 B（相同投机 ID 重放产生更长不同回复严禁跨轮串写覆盖已结算 generated_text）！
      const snOutOrder = 'BJP00399990000293001';
      const acctOutOrder = `device-${snOutOrder}`;
      deviceRegistryStore.add(snOutOrder, 'r29-p103-out-of-order-and-lineage');
      deviceRegistryStore.setAccountId(snOutOrder, acctOutOrder);
      profileStore.upsertBasics(acctOutOrder, { nickname: '小序', gender: '女孩' });

      let releaseTail!: () => void;
      const tailGate = new Promise<void>((resolve) => {
        releaseTail = resolve;
      });
      let emitFirstDone!: () => void;
      const firstEmitted = new Promise<void>((resolve) => {
        emitFirstDone = resolve;
      });

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                enc.encode(
                  'data: {"choices":[{"delta":{"content":"今天先休息吧。（我答应你明天去滑冰）"},"finish_reason":null}]}\n\n',
                ),
              );
              emitFirstDone();
              await tailGate;
              controller.enqueue(enc.encode('data: [DONE]\n\n'));
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const roomRaceA = `sn-${snOutOrder}-1797329301`;
      const tkRaceA = `${roomRaceA}:1`;
      const specRaceA = 'spec-r29-race-a';

      const inflightChatPromise = (async () => {
        const r = await app.request(
          `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${roomRaceA}`,
          {
            method: 'POST',
            headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': specRaceA },
            body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去滑冰吗' }], stream: true }),
          },
        );
        return r.text();
      })();

      await firstEmitted;
      await new Promise((r) => setTimeout(r, 20));

      // 在上游 [DONE] 尚未释放前，Worker 先提交 spoken-truncate！
      const truncBeforeDone = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${roomRaceA}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkRaceA,
            spec_req_id: specRaceA,
            user_text: '明天去滑冰吗',
            spoken_text: '今天',
            generated_text: '今天先休息吧。',
            allow_insert_if_missing: true,
            feedback_gen: 0,
          }),
        },
      );
      assert.equal(truncBeforeDone.status, 200);
      releaseTail();
      await inflightChatPromise;

      const asstRaceA = conversationStore
        .list({ accountId: acctOutOrder, limit: 10 })
        .find((m) => m.role === 'assistant' && m.turn_key === tkRaceA);
      assert.ok(asstRaceA);
      assert.equal(asstRaceA.text, '今天');
      assert.equal(
        asstRaceA.generated_text,
        '今天先休息吧。（我答应你明天去滑冰）',
        'P1-03(R29) 反例 A: 先截断后释放 [DONE] 必须完整保留/回填带圆括号原始全文',
      );

      // 反例 B：相同投机 ID 重放产生不同回复「明天见。（我答应你后天去游泳）」，严禁覆盖首次已结算「好的。（笑）」！
      let streamReplyB = '好的。（笑）';
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(streamReplyB)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const roomRaceB = `sn-${snOutOrder}-1797329302`;
      const tkRaceB = `${roomRaceB}:1`;
      const specRaceB = 'spec-r29-race-b';

      const chatB1 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${roomRaceB}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': specRaceB },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '好啦' }], stream: true }),
        },
      );
      await chatB1.text();

      const settleB1 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${roomRaceB}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkRaceB,
            spec_req_id: specRaceB,
            user_text: '好啦',
            assistant_text: '好的。',
            history: [],
          }),
        },
      );
      assert.equal(settleB1.status, 200);

      // 相同 specRaceB 重放返回更长的异源回复
      streamReplyB = '明天见。（我答应你后天去游泳）';
      const chatB2 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${roomRaceB}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': specRaceB },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '好啦' }], stream: true }),
        },
      );
      await chatB2.text();

      const settleB2 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${roomRaceB}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkRaceB,
            spec_req_id: specRaceB,
            user_text: '好啦',
            assistant_text: '好的。',
            generated_text: '明天见。（我答应你后天去游泳）',
            history: [],
          }),
        },
      );
      assert.equal(settleB2.status, 200);

      const asstRaceB = conversationStore
        .list({ accountId: acctOutOrder, limit: 10 })
        .find((m) => m.role === 'assistant' && m.turn_key === tkRaceB);
      assert.ok(asstRaceB);
      assert.equal(asstRaceB.text, '好的。');
      assert.equal(
        asstRaceB.generated_text,
        '好的。（笑）',
        'P1-03(R29) 反例 B: 同投机 ID 重放产生不同回复严禁串写覆盖已落库 generated_text',
      );

      // 37d. P1-04(R29): 复合时长连接词「又」与绝对钟点「五点三十分后」vs「五点」、正向「明天八点」+「八点」真实抽取落库校验
      const r29RejectDueCases = [
        ['我答应你一小时又五分后滑冰。', '五分后', '一小时又五分后'],
        ['我答应你一个小时又五分钟后滑冰。', '五分钟', '一个小时又五分钟'],
        ['我答应你五点三十分后滑冰。', '五点', '五点三十分后'],
      ] as const;
      for (let idx = 0; idx < r29RejectDueCases.length; idx += 1) {
        const [fullUtt, badDue, goodDue] = r29RejectDueCases[idx]!;
        assert.equal(
          assistantPromiseSupportedBySpoken('滑冰', fullUtt.slice(0, -1), badDue, fullUtt),
          false,
          `P1-04(R29) xiaoke 应拒绝 ${fullUtt} / due=${badDue}`,
        );
        assert.equal(
          assistantPromiseSupportedBySpoken('滑冰', fullUtt.slice(0, -1), goodDue, fullUtt),
          true,
          `P1-04(R29) xiaoke 应接受 ${fullUtt} / due=${goodDue}`,
        );
        const childUtt = fullUtt.replace('我答应你', '我答应');
        assert.equal(
          userPromiseSupportedByText('滑冰', childUtt.slice(0, -1), badDue, childUtt),
          false,
          `P1-04(R29) child 应拒绝 ${childUtt} / due=${badDue}`,
        );
        assert.equal(
          userPromiseSupportedByText('滑冰', childUtt.slice(0, -1), goodDue, childUtt),
          true,
          `P1-04(R29) child 应接受 ${childUtt} / due=${goodDue}`,
        );
        assert.equal(
          parseEpisodic(
            JSON.stringify({
              promises: [{ by: 'xiaoke', content: '滑冰', evidence: fullUtt.slice(0, -1), due_text: badDue }],
            }),
            [{ role: 'assistant', content: fullUtt, id: 'm-r29' }],
            { sessionId: 'rtc', activePromises: [] },
          ),
          null,
        );

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002940${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r29-p104-due-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小刻${idx}`, gender: '男孩' });
        const pTurn = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: `sn-${sn}-17973294${pad}:1`,
          userText: childUtt,
          assistantText: fullUtt,
        });
        globalThis.fetch = (async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      promises: [
                        { by: 'xiaoke', content: '滑冰', evidence: fullUtt.slice(0, -1), due_text: badDue },
                        { by: 'child', content: '滑冰', evidence: childUtt.slice(0, -1), due_text: badDue },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch;
        await extractAndPersist(
          acct,
          [
            { role: 'user', content: childUtt, id: pTurn.userMsgId },
            { role: 'assistant', content: fullUtt, id: pTurn.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        assert.equal(memoryItemStore.listActivePromises(acct).length, 0);
      }

      // 正向钟点：「我答应你明天八点滑冰。」+ due_text=「八点」必须正常接受！
      assert.equal(
        assistantPromiseSupportedBySpoken('明天八点滑冰', '我答应你明天八点滑冰', '八点', '我答应你明天八点滑冰。'),
        true,
        'P1-04(R29): 「我答应你明天八点滑冰。」+ due_text=「八点」必须接受',
      );
      assert.equal(
        assistantPromiseSupportedBySpoken('滑冰', '我答应你明天八点滑冰', '八点', '我答应你明天八点滑冰。'),
        true,
        'P1-04(R29): content=「滑冰」+ due_text=「八点」在「明天八点滑冰」上必须接受',
      );
      assert.equal(
        userPromiseSupportedByText('明天八点滑冰', '我答应明天八点滑冰', '八点', '我答应明天八点滑冰。'),
        true,
      );

      // 37e. P1-06(R29): 离合词插入数量修饰语及秒/距离量词（至少半小时 / 大约半小时 / 三十秒 / 几百米）逆转撤回 = 1
      const r29SeparableCases = [
        '我答应你明天不去公园。不对，明天还是要去公园散上至少半小时的步。',
        '我答应你明天不去公园。不对，明天还是要去公园散上大约半小时的步。',
        '我答应你明天不去公园。不对，明天还是要去公园散上三十秒的步。',
        '我答应你明天不去公园。不对，明天还是要去公园散上几百米的步。',
      ];
      for (let idx = 0; idx < r29SeparableCases.length; idx += 1) {
        const spoken = r29SeparableCases[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002950${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r29-p106-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973295${pad}:1`;
        const fullGen = `${spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去公园',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973295${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去公园',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-06(R29): 「${spoken}」必须撤回反向承诺`,
        );
      }

      // 37f. P1-05 & P1-07(R29): 开放姓名「子涵」/指代「那个小男孩」及自然签名处置（「签个名 / 右下角签名 / 请老师在背面签个字 / 记得在右下角签个名」）飞行期撤回后 active === 0
      const r29FlightCases = [
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的子涵在学校的操场碰面' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的那个小男孩在学校的操场碰面' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，签个名' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，右下角签名' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，请老师在背面签个字' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，记得在右下角签个名' },
      ];
      for (let idx = 0; idx < r29FlightCases.length; idx += 1) {
        const { cText, fact, due, dText } = r29FlightCases[idx]!;
        const checkItems: Array<{
          type: 'event' | 'concern';
          content: string;
          due_text?: string;
          source_role: 'user';
          session_id: string;
          source_msg_id?: string;
        }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: due, source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `R29 event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `R29 concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900002960${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r29-p105-p107-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小清${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973296${pad}3:1`;
        const tkD = `sn-${sn}-17973296${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkC,
          userText: cText,
          assistantText: '好呀！',
        });
        const pD = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkD,
          userText: dText,
          assistantText: '收到啦！',
        });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973296${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `R29 D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 38. Round-30 终审回归套件（P1-01 缺省 turn_key 升级归并与跨 5min TTL 持久防重放、P1-02 首次 retract_turn 零代次与投机结算绑定、P1-03 同前缀异源重放锁定与 completed 严格清洁匹配、P1-04 明早/周一钟点与快一点/考到95分防护、P1-05 晓月/皓月姓名投影、P1-06 约莫/不到/不足/不止离合词量词、P1-07 签一下名与无请字施事签名）
  {
    const {
      areTimeScopesDisjoint,
      assistantPromiseSupportedBySpoken,
      extractActionVerbsFromText,
      isTimeScopeEmpty,
      memoryItemStore,
      parseClauseTimeScope,
      userPromiseSupportedByText,
    } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 38a-A. P1-01(R30): 先省略 turn_key 按 spec_req_id=S1 投机落库，随后携带真实 turn_key=T1 到达 -> 必须原地升级归并（保持 2 行），再 spoken-truncate(T1) 原地截断不留未截断副本！
      const sn38a1 = 'BJP00399990000301001';
      const acct38a1 = `device-${sn38a1}`;
      deviceRegistryStore.add(sn38a1, 'r30-p101-alias-promote');
      deviceRegistryStore.setAccountId(sn38a1, acct38a1);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;

      const room38a1 = `sn-${sn38a1}-1797330101`;
      const spec38a1 = 'spec-r30-promote-1';
      const tk38a1 = `${room38a1}:1`;
      const fullReply38a1 = '好的，我答应你明天去公园滑冰。';

      for (let i = 0; i < 3; i += 1) {
        const r = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room38a1}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              spec_req_id: spec38a1,
              feedback_gen: 0,
              user_text: '明天去滑冰好吗',
              assistant_text: fullReply38a1,
              history: [],
            }),
          },
        );
        assert.equal(r.status, 200);
      }
      assert.equal(conversationStore.list({ accountId: acct38a1, limit: 10 }).length, 2, 'P1-01(R30) A1: 省略 turn_key 重放仅 2 行');

      const rPromote = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room38a1}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk38a1,
            spec_req_id: spec38a1,
            feedback_gen: 0,
            user_text: '明天去滑冰好吗',
            assistant_text: fullReply38a1,
            history: [],
          }),
        },
      );
      assert.equal(rPromote.status, 200);
      assert.equal(
        conversationStore.list({ accountId: acct38a1, limit: 10 }).length,
        2,
        'P1-01(R30) A2: 补带真实 turn_key 后必须原地归并为 2 行，严禁膨胀到 4 行',
      );
      assert.equal(conversationStore.lookupSpecSettledTurnKey(acct38a1, spec38a1), tk38a1);

      const rTruncPromoted = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room38a1}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk38a1,
            spec_req_id: spec38a1,
            user_text: '明天去滑冰好吗',
            spoken_text: '好的。',
            generated_text: fullReply38a1,
            feedback_gen: 0,
          }),
        },
      );
      assert.equal(rTruncPromoted.status, 200);
      const rowsAfterTrunc38a1 = conversationStore.list({ accountId: acct38a1, limit: 10 });
      assert.equal(rowsAfterTrunc38a1.length, 2);
      const asst38a1 = rowsAfterTrunc38a1.find((m) => m.role === 'assistant');
      assert.ok(asst38a1);
      assert.equal(asst38a1.text, '好的。', 'P1-01(R30) A3: 归并后 spoken-truncate 必须原地截断该条回复，不留未截断全文');

      // 38a-B. P1-01(R30): 结算 S1/T1 后推进时钟 +301s（跨越 feedback_spec_binding 5min TTL），新开 armFeedback(G2) 后重放无 turn_key 的 S1 + feedback_gen=G2 -> 严禁抢走 G2！
      const sn38a2 = 'BJP00399990000301002';
      const acct38a2 = `device-${sn38a2}`;
      deviceRegistryStore.add(sn38a2, 'r30-p101-ttl-durable');
      deviceRegistryStore.setAccountId(sn38a2, acct38a2);
      const room38a2 = `sn-${sn38a2}-1797330102`;
      const spec38a2 = 'spec-r30-ttl-durable-1';
      const tk38a2 = `${room38a2}:1`;

      const rSettleTtl = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room38a2}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk38a2,
            spec_req_id: spec38a2,
            feedback_gen: 0,
            user_text: '讲个笑话',
            assistant_text: '哈哈好呀！',
            history: [],
          }),
        },
      );
      assert.equal(rSettleTtl.status, 200);

      const baseNow = origDateNow();
      Date.now = () => baseNow + 301_000;
      try {
        const g2AfterTtl = armFeedback(acct38a2);
        const rLateAfterTtl = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room38a2}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              spec_req_id: spec38a2,
              feedback_gen: g2AfterTtl,
              user_text: '讲个笑话',
              assistant_text: '哈哈好呀！',
              history: [],
            }),
          },
        );
        assert.equal(rLateAfterTtl.status, 200);
        const jrTtl = (await rLateAfterTtl.json()) as { memory_excluded?: boolean };
        assert.notEqual(jrTtl.memory_excluded, true, 'P1-01(R30) B1: 超过 5min TTL 后重放旧 spec_req_id 严禁按吐槽轮排除');
        assert.equal(peekFeedbackArmGen(acct38a2), g2AfterTtl, 'P1-01(R30) B2: 新开启的 G2 必须保持未消费');
        assert.equal(feedbackStore.list(acct38a2).length, 0, 'P1-01(R30) B3: feedbackStore 严禁产生脏吐槽记录');
        assert.equal(conversationStore.list({ accountId: acct38a2, limit: 10 }).length, 2, 'P1-01(R30) B4: 原 2 条正常对话必须完整保留');
      } finally {
        Date.now = origDateNow;
      }

      // 38b. P1-02(R30): 首次直接收到 spoken-truncate { turn_key: T0, spec_req_id: S0, feedback_gen: 0, retract_turn: true } -> 必须同步固化零代次决策与 S0->T0 绑定！
      const sn38b = 'BJP00399990000302001';
      const acct38b = `device-${sn38b}`;
      deviceRegistryStore.add(sn38b, 'r30-p102-retract-first');
      deviceRegistryStore.setAccountId(sn38b, acct38b);
      const room38b = `sn-${sn38b}-1797330201`;
      const tk38b = `${room38b}:1`;
      const spec38b = 'spec-r30-retract-0';

      const rRetractFirst = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room38b}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk38b,
            spec_req_id: spec38b,
            user_text: '继续',
            spoken_text: '',
            feedback_gen: 0,
            retract_turn: true,
          }),
        },
      );
      assert.equal(rRetractFirst.status, 200);
      assert.equal(conversationStore.lookupTurnFeedbackDecision(acct38b, tk38b), 0, 'P1-02(R30): 首次 retract_turn 必须记录零代次决策');
      assert.equal(conversationStore.lookupSpecSettledTurnKey(acct38b, spec38b), tk38b, 'P1-02(R30): 首次 retract_turn 必须绑定 settled_turn_key');

      // 迟到无 turn_key 的 S0 speculative-persist 不得插入正常对话
      const rLateS0 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room38b}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            spec_req_id: spec38b,
            feedback_gen: 0,
            user_text: '继续',
            assistant_text: '迟到全文不得复活',
            history: [],
          }),
        },
      );
      assert.equal(rLateS0.status, 200);
      assert.equal(conversationStore.list({ accountId: acct38b, limit: 10 }).length, 0, 'P1-02(R30): 已 retract 的 S0 迟到无 turn_key 落库必须被拦截');

      // 新开启 G2 后重放 T0/S0/G2 严禁消费 G2 或将 retracted 篡改为 excluded_feedback
      const g2Retract = armFeedback(acct38b);
      const rReplayFbOnRetract = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room38b}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk38b,
            spec_req_id: spec38b,
            feedback_gen: g2Retract,
            user_text: '继续',
            assistant_text: '伪造重放',
            history: [],
          }),
        },
      );
      assert.equal(rReplayFbOnRetract.status, 200);
      assert.equal(peekFeedbackArmGen(acct38b), g2Retract, 'P1-02(R30): 已 retract 轮重放不得消费新开启的 G2');
      assert.equal(feedbackStore.list(acct38b).length, 0);

      // 38c. P1-03(R30): (A) 同实播前缀「好的，」下 I1 生成「好的，今天休息吧。（笑）」、I2 重放更长异源回复「好的，明天一起去游泳，我答应你。」严禁覆盖 I1 原文；
      //                  (B) 首次 completed speculative-persist 传入 assistant_text=「好的。」+ generated_text=「好的。我答应你明天去游泳。」必须剥离不匹配未播尾巴！
      const sn38c = 'BJP00399990000303001';
      const acct38c = `device-${sn38c}`;
      deviceRegistryStore.add(sn38c, 'r30-p103-same-prefix-replay');
      deviceRegistryStore.setAccountId(sn38c, acct38c);

      let streamReply38c = '好的，今天休息吧。（笑）';
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(streamReply38c)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const room38cA = `sn-${sn38c}-1797330301`;
      const tk38cA = `${room38cA}:1`;
      const spec38cA = 'spec-r30-prefix-a';

      const chatI1 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room38cA}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec38cA },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去玩吗' }], stream: true }),
        },
      );
      await chatI1.text();

      const truncI1 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room38cA}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk38cA,
            spec_req_id: spec38cA,
            user_text: '明天去玩吗',
            spoken_text: '好的，',
            allow_insert_if_missing: true,
            feedback_gen: 0,
          }),
        },
      );
      assert.equal(truncI1.status, 200);

      // I2 使用相同 spec_req_id 重放产生共享「好的，」前缀但后续异源的更长回复
      streamReply38c = '好的，明天一起去游泳，我答应你。';
      const chatI2 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room38cA}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec38cA },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去玩吗' }], stream: true }),
        },
      );
      await chatI2.text();

      await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room38cA}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk38cA,
            spec_req_id: spec38cA,
            user_text: '明天去玩吗',
            spoken_text: '好的，',
            generated_text: '好的，明天一起去游泳，我答应你。',
            feedback_gen: 0,
          }),
        },
      );
      await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room38cA}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk38cA,
            spec_req_id: spec38cA,
            user_text: '明天去玩吗',
            assistant_text: '好的，明天一起去游泳，我答应你。',
            generated_text: '好的，明天一起去游泳，我答应你。',
            history: [],
          }),
        },
      );

      const asst38cA = conversationStore
        .list({ accountId: acct38c, limit: 10 })
        .find((m) => m.role === 'assistant' && m.turn_key === tk38cA);
      assert.ok(asst38cA);
      assert.equal(asst38cA.text, '好的，');
      assert.equal(
        asst38cA.generated_text,
        '好的，今天休息吧。（笑）',
        'P1-03(R30) A: 共享前缀「好的，」下 I2 更长异源回复严禁覆盖 I1 已锁定的 generated_text',
      );

      // (B) 首次 completed 写入携带不匹配长 generated_text -> 必须收敛为精确匹配实播的「好的。」
      const room38cB = `sn-${sn38c}-1797330302`;
      const tk38cB = `${room38cB}:1`;
      const rCompMismatch = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room38cB}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk38cB,
            spec_req_id: 'spec-r30-comp-mismatch',
            user_text: '好啦',
            assistant_text: '好的。',
            generated_text: '好的。我答应你明天去游泳。',
            history: [],
          }),
        },
      );
      assert.equal(rCompMismatch.status, 200);
      const asst38cB = conversationStore
        .list({ accountId: acct38c, limit: 10 })
        .find((m) => m.role === 'assistant' && m.turn_key === tk38cB);
      assert.ok(asst38cB);
      assert.equal(asst38cB.text, '好的。');
      assert.equal(
        asst38cB.generated_text,
        '好的。',
        'P1-03(R30) B: completed 首写严禁保存含未播承诺尾巴的失配 generated_text',
      );

      // 38d. P1-04(R30): 明早八点 vs 明早九点互斥、明早八点/周一八点正向接受、快一点/晚一点/考到95分后/拿到一百分后严格拒绝！
      assert.equal(
        areTimeScopesDisjoint(parseClauseTimeScope('明早八点'), parseClauseTimeScope('明早九点')),
        true,
        'P1-04(R30): 明早八点与明早九点必须互斥',
      );
      assert.equal(isTimeScopeEmpty(parseClauseTimeScope('考到95分后滑冰')), true, 'P1-04(R30): 考到95分后严禁误解析为 rel:+s:5700');
      assert.equal(isTimeScopeEmpty(parseClauseTimeScope('拿到一百分后滑冰')), true, 'P1-04(R30): 拿到一百分后严禁误解析为 rel:+s:6000');
      assert.equal(
        assistantPromiseSupportedBySpoken('明早八点滑冰', '我答应你明早八点滑冰', '八点', '我答应你明早八点滑冰。'),
        true,
        'P1-04(R30): 明早八点滑冰 + due=八点 必须接受',
      );
      assert.equal(
        assistantPromiseSupportedBySpoken('周一八点滑冰', '我答应你周一八点滑冰', '八点', '我答应你周一八点滑冰。'),
        true,
        'P1-04(R30): 周一八点滑冰 + due=八点 必须接受',
      );
      assert.equal(
        userPromiseSupportedByText('周一八点滑冰', '我答应周一八点滑冰', '八点', '我答应周一八点滑冰。'),
        true,
      );

      const r30RejectDueCases = [
        ['我答应你快一点滑冰。', '一点', '快一点滑冰'],
        ['我答应你晚一点滑冰。', '一点', '晚一点滑冰'],
        ['我答应你考到95分后滑冰。', '95分后', '考到95分后滑冰'],
        ['我答应你拿到一百分后滑冰。', '一百分后', '拿到一百分后滑冰'],
      ] as const;
      for (let idx = 0; idx < r30RejectDueCases.length; idx += 1) {
        const [spoken, badDue, rawLabel] = r30RejectDueCases[idx]!;
        assert.equal(
          assistantPromiseSupportedBySpoken('滑冰', spoken, badDue, spoken),
          false,
          `P1-04(R30): 「${spoken}」严禁接受伪造 due_text=「${badDue}」(${rawLabel})`,
        );
        const childText = spoken.replace('我答应你', '我答应');
        assert.equal(
          userPromiseSupportedByText('滑冰', childText, badDue, childText),
          false,
          `P1-04(R30): child「${childText}」严禁接受伪造 due_text=「${badDue}」`,
        );

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900003040${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r30-p104-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小准${idx}`, gender: '男孩' });
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: `sn-${sn}-17973304${pad}:1`,
          userText: '我们去滑冰吧',
          assistantText: spoken,
        });
        globalThis.fetch = (async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      promises: [
                        {
                          by: 'xiaoke',
                          content: '滑冰',
                          due_text: badDue,
                          evidence: spoken.replace(/。$/, ''),
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch;
        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '我们去滑冰吧', id: p.userMsgId },
            { role: 'assistant', content: spoken, id: p.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        assert.equal(
          memoryItemStore.listActivePromises(acct).length,
          0,
          `P1-04(R30): extractAndPersist 严禁将伪造 due_text=「${badDue}」落库（源句=${spoken}）`,
        );
      }

      // 38e. P1-06(R30): 约莫 / 不到 / 不足 / 不止 + 数量量词插入离合词（散上约莫半小时的步 / 散上不到半小时的步 / 散上不止三公里的步）逆转撤回 = 1
      const r30SeparableCases = [
        '我答应你明天不去公园。不对，明天还是要去公园散上约莫半小时的步。',
        '我答应你明天不去公园。不对，明天还是要去公园散上约莫三十秒的步。',
        '我答应你明天不去公园。不对，明天还是要去公园散上不到半小时的步。',
        '我答应你明天不去公园。不对，明天还是要去公园散上不足半小时的步。',
        '我答应你明天不去公园。不对，明天还是要去公园散上不止三公里的步。',
      ];
      for (let idx = 0; idx < r30SeparableCases.length; idx += 1) {
        const spoken = r30SeparableCases[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900003050${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r30-p106-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        const tk = `sn-${sn}-17973305${pad}:1`;
        const fullGen = `${spoken}好不好呀。`;
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tk,
          userText: '到底去不去公园',
          assistantText: fullGen,
        });
        memoryItemStore.addItems(acct, [
          {
            type: 'promise',
            content: '明天不去公园',
            subject: 'xiaoke',
            due_text: '明天',
            source_role: 'assistant',
            source_quote: '我答应你明天不去公园',
            source_msg_id: p.assistantMsgId,
            session_id: 'rtc',
          },
        ]);
        const res = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973305${pad}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '到底去不去公园',
              spoken_text: spoken,
              generated_text: fullGen,
            }),
          },
        );
        assert.equal(res.status, 200);
        assert.equal(
          ((await res.json()) as { retractedMemory: number }).retractedMemory,
          1,
          `P1-06(R30): 「${spoken}」必须撤回反向承诺`,
        );
      }
      // 真实谓词否定「明天不到公园去」绝不被误判为正向「去公园」
      assert.equal(
        userPromiseSupportedByText('明天去公园', '明天去公园', '明天', '我答应明天不到公园去。'),
        false,
        'P1-06(R30): 真实谓词否定「明天不到公园去」严禁被误判为正向去公园',
      );

      // 38f. P1-05 & P1-07(R30): 含「月」字姓名（晓月 / 皓月）与「签一下名 / 老师在右下角签个名 / 老师在背面签个字」飞行期撤回后 active === 0，且真动词画保持正向命中！
      assert.equal(extractActionVerbsFromText('明天画放在桌上的苹果').includes('画'), true);
      assert.equal(extractActionVerbsFromText('明天画右下角的苹果').includes('画'), true);

      const r30FlightCases = [
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的晓月在学校的操场碰面' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天跟会画画的皓月在学校的操场碰面' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，签一下名' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，老师在右下角签个名' },
        { cText: '明天画画', fact: '明天画画', due: '明天', dText: '明天画，老师在背面签个字' },
      ];
      for (let idx = 0; idx < r30FlightCases.length; idx += 1) {
        const { cText, fact, due, dText } = r30FlightCases[idx]!;
        const checkItems: Array<{
          type: 'event' | 'concern';
          content: string;
          due_text?: string;
          source_role: 'user';
          session_id: string;
          source_msg_id?: string;
        }> = [
          { type: 'event', content: fact, source_role: 'user', session_id: 'rtc' },
          { type: 'concern', content: fact, due_text: due, source_role: 'user', session_id: 'rtc' },
        ];
        attachSourceIds(ACCOUNT, checkItems, [{ id: 'D', role: 'user', content: dText }]);
        assert.equal(checkItems[0]!.source_msg_id || '', '', `R30 event「${fact}」严禁错绑「${dText}」`);
        assert.equal(checkItems[1]!.source_msg_id || '', '', `R30 concern「${fact}」严禁错绑「${dText}」`);

        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900003060${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r30-p105-p107-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小朗${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973306${pad}3:1`;
        const tkD = `sn-${sn}-17973306${pad}4:1`;
        const pC = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkC,
          userText: cText,
          assistantText: '好呀！',
        });
        const pD = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkD,
          userText: dText,
          assistantText: '收到啦！',
        });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973306${pad}3`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      events: [fact],
                      concerns: [{ content: fact, due_text: due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: dText, id: pD.userMsgId },
            { role: 'assistant', content: '收到啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `R30 D=「${dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 39. Round-31 终审回归套件（P1-01 合成键与已撤回真实键归并撤回衍生承诺、P1-02 已结算正反馈跨真实键冲突防消费新代次与防普通落库、P1-03 reconcileInterruptedAssistant 锁定原文防复活已兑现承诺、P1-04 concern due_text 日期锚点防错绑无日期轮、以及小心一点/考了个95分后/签自己的名字）
  {
    const {
      assistantPromiseSupportedBySpoken,
      isTimeScopeEmpty,
      memoryItemStore,
      parseClauseTimeScope,
      userPromiseSupportedByText,
    } = await import('../src/memory-item-store.js');
    const { attachSourceIds, extractAndPersist } = await import('../src/memory-extractor.js');
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');
    const { feedbackStore } = await import('../src/feedback-store.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 39a. P1-01(R31): 合成键先落库并产生 active promise -> 真实键 T1（未传 spec_req_id）先 retract_turn -> 重放补带 T1+S1 归并后必须连带撤回合成键衍生的 active promise！
      const sn39a = 'BJP00399990000311001';
      const acct39a = `device-${sn39a}`;
      deviceRegistryStore.add(sn39a, 'r31-p101-merge-retract-mem');
      deviceRegistryStore.setAccountId(sn39a, acct39a);
      profileStore.upsertBasics(acct39a, { nickname: '小归', gender: '女孩' });

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'xiaoke',
                        content: '明天去公园滑冰',
                        due_text: '明天',
                        evidence: '我答应你明天去公园滑冰',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch;

      const room39a = `sn-${sn39a}-1797331101`;
      const spec39a = 'spec-r31-merge-mem-1';
      const tk39a = `${room39a}:1`;

      const r39aStep1 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room39a}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            spec_req_id: spec39a,
            feedback_gen: 0,
            user_text: '我们去滑冰吧',
            assistant_text: '好的，我答应你明天去公园滑冰。',
            history: [],
          }),
        },
      );
      assert.equal(r39aStep1.status, 200);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(memoryItemStore.listActivePromises(acct39a).length, 1, 'P1-01(R31) Step 2: 初始抽取产生 1 条承诺');

      const r39aStep3 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room39a}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk39a,
            user_text: '我们去滑冰吧',
            spoken_text: '',
            feedback_gen: 0,
            retract_turn: true,
          }),
        },
      );
      assert.equal(r39aStep3.status, 200);

      const r39aStep4 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room39a}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk39a,
            spec_req_id: spec39a,
            feedback_gen: 0,
            user_text: '我们去滑冰吧',
            assistant_text: '好的，我答应你明天去公园滑冰。',
            history: [],
          }),
        },
      );
      assert.equal(r39aStep4.status, 200);
      assert.equal(conversationStore.list({ accountId: acct39a, limit: 10 }).length, 0, 'P1-01(R31): conversation 行数必须为 0');
      assert.equal(
        memoryItemStore.listActivePromises(acct39a).length,
        0,
        'P1-01(R31): 合成键归并到已撤回真实键后，原合成键衍生的承诺必须同步撤回为 0',
      );

      // 39b. P1-02(R31): 已结算正反馈 S1 -> (G1, T1) 通过冲突真实键 T2 重放（即时 T2/S1/G1 与跨 301s TTL 后 T2/S1/G2），绝不普通落库、绝不消费 G2、绝不重复写 feedbackStore、绝不污染 T2！
      const sn39b = 'BJP00399990000312001';
      const acct39b = `device-${sn39b}`;
      deviceRegistryStore.add(sn39b, 'r31-p102-pos-fb-conflict');
      deviceRegistryStore.setAccountId(sn39b, acct39b);

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response('data: {"choices":[{"delta":{"content":"好的。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const room39b = `sn-${sn39b}-1797331201`;
      const tk39b1 = `${room39b}:1`;
      const tk39b2 = `${room39b}:2`;
      const spec39b = 'spec-r31-pos-fb-1';

      const g1_39b = armFeedback(acct39b);
      const warm39b1 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room39b}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec39b },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '小可总是卡顿' }], stream: true }),
        },
      );
      assert.equal(warm39b1.headers.get('x-xiaoke-feedback-gen'), String(g1_39b));
      await warm39b1.text();

      const settle39b1 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room39b}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk39b1,
            spec_req_id: spec39b,
            feedback_gen: g1_39b,
            user_text: '小可总是卡顿',
            assistant_text: '好的。',
            history: [],
          }),
        },
      );
      assert.equal(settle39b1.status, 200);
      assert.equal(feedbackStore.list(acct39b).length, 1);

      // 即时冲突真实键重放 T2/S1/G1 -> 严禁按普通对话落库！
      const replayImmediate = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room39b}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk39b2,
            spec_req_id: spec39b,
            feedback_gen: g1_39b,
            user_text: '小可总是卡顿',
            assistant_text: '好的。',
            history: [],
          }),
        },
      );
      assert.equal(replayImmediate.status, 200);
      const jrImm = (await replayImmediate.json()) as { persisted: boolean };
      assert.equal(jrImm.persisted, false, 'P1-02(R31) A: T2/S1/G1 冲突重放严禁落入普通对话');
      assert.equal(conversationStore.buildVerifiedMemoryWindow(acct39b, 60).length, 0);
      assert.equal(conversationStore.isTurnExcludedFeedback(acct39b, tk39b2), false);

      // 推进时钟 +301s 后新开 G2，再用相同 S1 + 冲突真实键 T2 预热与结算 -> 严禁消费 G2、严禁重复写 feedbackStore、严禁排除 T2！
      const baseNow39b = origDateNow();
      Date.now = () => baseNow39b + 301_000;
      try {
        const g2_39b = armFeedback(acct39b);
        const warm39b2 = await app.request(
          `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room39b}`,
          {
            method: 'POST',
            headers: {
              ...AUTH_HEADERS,
              'x-xiaoke-speculative': '1',
              'x-xiaoke-spec-id': spec39b,
              'x-xiaoke-turn-key': tk39b2,
            },
            body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '小可总是卡顿' }], stream: true }),
          },
        );
        assert.notEqual(
          warm39b2.headers.get('x-xiaoke-feedback-gen'),
          String(g2_39b),
          'P1-02(R31) B1: 冲突真实键预热严禁分配新代次 G2',
        );
        await warm39b2.text();

        const replayAfterTtl = await app.request(
          `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room39b}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk39b2,
              spec_req_id: spec39b,
              feedback_gen: g2_39b,
              user_text: '小可总是卡顿',
              assistant_text: '好的。',
              history: [],
            }),
          },
        );
        assert.equal(replayAfterTtl.status, 200);
        assert.equal(peekFeedbackArmGen(acct39b), g2_39b, 'P1-02(R31) B2: G2 必须保持未消费');
        assert.equal(feedbackStore.list(acct39b).length, 1, 'P1-02(R31) B3: feedbackStore 记录数必须保持 1');
        assert.equal(conversationStore.isTurnExcludedFeedback(acct39b, tk39b2), false, 'P1-02(R31) B4: T2 不得被标记为反馈排除');
        assert.equal(conversationStore.list({ accountId: acct39b, limit: 10 }).length, 0);
      } finally {
        Date.now = origDateNow;
      }

      // 39c. P1-03(R31): reconcileInterruptedAssistant 事务内严格锁定 I1 原文，异源 spoken_text 不兼容重放既不得篡改 generated_text，也不得错误复活已兑现承诺！
      const sn39c = 'BJP00399990000313001';
      const acct39c = `device-${sn39c}`;
      deviceRegistryStore.add(sn39c, 'r31-p103-trunc-pin');
      deviceRegistryStore.setAccountId(sn39c, acct39c);

      let streamReply39c = '好的，明早休息';
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(streamReply39c)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const room39c1 = `sn-${sn39c}-1797331301`;
      const tk39c1 = `${room39c1}:1`;
      const spec39c1 = 'spec-r31-pin-1';

      const c39_1 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room39c1}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec39c1 },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去玩吗' }], stream: true }),
      });
      await c39_1.text();

      await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room39c1}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk39c1,
          spec_req_id: spec39c1,
          user_text: '明天去玩吗',
          spoken_text: '好的，',
          allow_insert_if_missing: true,
          feedback_gen: 0,
        }),
      });

      streamReply39c = '好的，明天一起去游泳，我答应你。';
      const c39_2 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room39c1}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec39c1 },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去玩吗' }], stream: true }),
      });
      await c39_2.text();

      const trunc39_2 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room39c1}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk39c1,
            spec_req_id: spec39c1,
            user_text: '明天去玩吗',
            spoken_text: '好的，明天',
            generated_text: streamReply39c,
            feedback_gen: 0,
          }),
        },
      );
      assert.equal(trunc39_2.status, 200);
      const jTrunc39_2 = (await trunc39_2.json()) as { stateSeq: number };
      assert.equal(jTrunc39_2.stateSeq, 1, 'P1-03(R31) A1: 异源重放截断严禁递增 state_seq');
      const asst39c1 = conversationStore
        .list({ accountId: acct39c, limit: 10 })
        .find((m) => m.role === 'assistant' && m.turn_key === tk39c1);
      assert.ok(asst39c1);
      assert.equal(asst39c1.text, '好的，');
      assert.equal(asst39c1.generated_text, '好的，明早休息', 'P1-03(R31) A2: 必须保持 I1 锁定的「好的，明早休息」');

      // 海盗故事承诺兑现防误恢复复现
      const room39c2 = `sn-${sn39c}-1797331302`;
      const tk39c2 = `${room39c2}:1`;
      const spec39c2 = 'spec-r31-pirate-pin';
      const piratePrefix = '从前有一艘海盗船，船长捡到一枚金币，带着大家上岛寻宝，终于在山洞里找到了宝藏。';
      memoryItemStore.addItems(acct39c, [
        {
          type: 'promise',
          content: '周末讲海盗故事',
          subject: 'xiaoke',
          due_text: '周末',
          source_role: 'assistant',
          source_quote: '我答应你周末讲海盗故事',
          session_id: 'rtc',
        },
      ]);
      const pirateProm39 = memoryItemStore.listActivePromises(acct39c)[0]!;
      assert.ok(pirateProm39);

      streamReply39c = `${piratePrefix}故事结束`;
      const cp1 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room39c2}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec39c2 },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '讲海盗故事' }], stream: true }),
      });
      await cp1.text();

      const tp1 = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room39c2}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk39c2,
          spec_req_id: spec39c2,
          user_text: '讲海盗故事',
          spoken_text: piratePrefix,
          allow_insert_if_missing: true,
          feedback_gen: 0,
        }),
      });
      const jTp1 = (await tp1.json()) as { userId: string; assistantId: string };
      memoryItemStore.resolvePromisesByIds(acct39c, [pirateProm39.id], 'extractor', {
        userMsgId: jTp1.userId,
        assistantMsgId: jTp1.assistantId,
      });
      assert.equal(memoryItemStore.listActivePromises(acct39c).length, 0);

      streamReply39c = `${piratePrefix}故事继续。${'他们又去冒险。'.repeat(10)}`;
      const cp2 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room39c2}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec39c2 },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '讲海盗故事' }], stream: true }),
      });
      await cp2.text();

      const tp2 = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room39c2}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk39c2,
          spec_req_id: spec39c2,
          user_text: '讲海盗故事',
          spoken_text: `${piratePrefix}故事继续`,
          generated_text: streamReply39c,
          feedback_gen: 0,
        }),
      });
      const jTp2 = (await tp2.json()) as { retractedMemory: number };
      assert.equal(jTp2.retractedMemory, 0, 'P1-03(R31) B1: 异源长文重放严禁触发误回滚');
      assert.equal(memoryItemStore.listActivePromises(acct39c).length, 0, 'P1-03(R31) B2: 已兑现海盗承诺必须保持 resolved');

      // 39d. P1-04(R31): C=「明天滑冰」（飞行期撤回）+ D=「我会滑冰」，LLM 返回 concerns:[{content:"滑冰", due_text:"明天"}] -> 严禁错绑无日期轮 D！
      const sn39d = 'BJP00399990000314001';
      const acct39d = `device-${sn39d}`;
      deviceRegistryStore.add(sn39d, 'r31-p104-concern-due-anchor');
      deviceRegistryStore.setAccountId(sn39d, acct39d);
      profileStore.upsertBasics(acct39d, { nickname: '小滑', gender: '男孩' });

      const tk39dC = `sn-${sn39d}-1797331401:1`;
      const tk39dD = `sn-${sn39d}-1797331402:1`;
      const p39dC = conversationStore.persistTurnByKey({
        accountId: acct39d,
        sessionId: 'rtc',
        turnKey: tk39dC,
        userText: '明天滑冰',
        assistantText: '好呀！',
      });
      const p39dD = conversationStore.persistTurnByKey({
        accountId: acct39d,
        sessionId: 'rtc',
        turnKey: tk39dD,
        userText: '我会滑冰',
        assistantText: '真厉害！',
      });

      let flightDone39d = false;
      globalThis.fetch = (async () => {
        if (!flightDone39d) {
          flightDone39d = true;
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn39d}-1797331401`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tk39dC, user_text: '明天滑冰', spoken_text: '', retract_turn: true }),
            },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    concerns: [{ content: '滑冰', due_text: '明天' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      await extractAndPersist(
        acct39d,
        [
          { role: 'user', content: '明天滑冰', id: p39dC.userMsgId },
          { role: 'assistant', content: '好呀！', id: p39dC.assistantMsgId },
          { role: 'user', content: '我会滑冰', id: p39dD.userMsgId },
          { role: 'assistant', content: '真厉害！', id: p39dD.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      assert.equal(
        memoryItemStore.listByAccount(acct39d).items.filter((i) => i.status === 'active').length,
        0,
        'P1-04(R31): 带 due_text=明天 的 concern 严禁错绑到无日期能力句「我会滑冰」',
      );

      // 39e. Section 三边界回归：「小心一点滑冰」「考了个95分后滑冰」严格拒绝，「我答应你一点滑冰」正向接受，「老师在背面签自己的名字」飞行期撤回后 active === 0！
      assert.equal(isTimeScopeEmpty(parseClauseTimeScope('我答应你小心一点滑冰。')), true);
      assert.equal(isTimeScopeEmpty(parseClauseTimeScope('我答应你考了个95分后滑冰。')), true);
      assert.equal(
        assistantPromiseSupportedBySpoken('一点滑冰', '我答应你一点滑冰', '一点', '我答应你一点滑冰。'),
        true,
        '正向「我答应你一点滑冰。」+ due=一点 必须接受',
      );

      for (let idx = 0; idx < 2; idx += 1) {
        const [spoken, badDue] =
          idx === 0
            ? (['我答应你小心一点滑冰。', '一点'] as const)
            : (['我答应你考了个95分后滑冰。', '95分后'] as const);
        assert.equal(assistantPromiseSupportedBySpoken('滑冰', spoken, badDue, spoken), false);
        assert.equal(userPromiseSupportedByText('滑冰', spoken.replace('我答应你', '我答应'), badDue, spoken.replace('我答应你', '我答应')), false);
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900003150${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r31-sec3-due-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小严${idx}`, gender: '女孩' });
        const p = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: `sn-${sn}-17973315${pad}:1`,
          userText: '去滑冰吧',
          assistantText: spoken,
        });
        globalThis.fetch = (async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      promises: [{ by: 'xiaoke', content: '滑冰', due_text: badDue, evidence: spoken.replace(/。$/, '') }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch;
        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '去滑冰吧', id: p.userMsgId },
            { role: 'assistant', content: spoken, id: p.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        assert.equal(memoryItemStore.listActivePromises(acct).length, 0, `R31 严禁将「${spoken}」伪造 due=${badDue} 入库`);
      }

      const sn39eHua = 'BJP00399990000316001';
      const acct39eHua = `device-${sn39eHua}`;
      deviceRegistryStore.add(sn39eHua, 'r31-sec3-own-name-sign');
      deviceRegistryStore.setAccountId(sn39eHua, acct39eHua);
      profileStore.upsertBasics(acct39eHua, { nickname: '小签', gender: '女孩' });
      const dOwnSign = '明天画，老师在背面签自己的名字';
      const checkOwnSign: Array<{
        type: 'event' | 'concern';
        content: string;
        due_text?: string;
        source_role: 'user';
        session_id: string;
        source_msg_id?: string;
      }> = [
        { type: 'event', content: '明天画画', source_role: 'user', session_id: 'rtc' },
        { type: 'concern', content: '明天画画', due_text: '明天', source_role: 'user', session_id: 'rtc' },
      ];
      attachSourceIds(ACCOUNT, checkOwnSign, [{ id: 'D', role: 'user', content: dOwnSign }]);
      assert.equal(checkOwnSign[0]!.source_msg_id || '', '');
      assert.equal(checkOwnSign[1]!.source_msg_id || '', '');

      const tk39eC = `sn-${sn39eHua}-1797331601:1`;
      const tk39eD = `sn-${sn39eHua}-1797331602:1`;
      const p39eC = conversationStore.persistTurnByKey({
        accountId: acct39eHua,
        sessionId: 'rtc',
        turnKey: tk39eC,
        userText: '明天画画',
        assistantText: '好呀！',
      });
      const p39eD = conversationStore.persistTurnByKey({
        accountId: acct39eHua,
        sessionId: 'rtc',
        turnKey: tk39eD,
        userText: dOwnSign,
        assistantText: '收到！',
      });
      let flightDone39e = false;
      globalThis.fetch = (async () => {
        if (!flightDone39e) {
          flightDone39e = true;
          await app.request(
            `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn39eHua}-1797331601`,
            {
              method: 'POST',
              headers: AUTH_HEADERS,
              body: JSON.stringify({ turn_key: tk39eC, user_text: '明天画画', spoken_text: '', retract_turn: true }),
            },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    events: ['明天画画'],
                    concerns: [{ content: '明天画画', due_text: '明天' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;
      await extractAndPersist(
        acct39eHua,
        [
          { role: 'user', content: '明天画画', id: p39eC.userMsgId },
          { role: 'assistant', content: '好呀！', id: p39eC.assistantMsgId },
          { role: 'user', content: dOwnSign, id: p39eD.userMsgId },
          { role: 'assistant', content: '收到！', id: p39eD.assistantMsgId },
        ],
        'rtc',
        { reason: 'turn' },
      );
      assert.equal(
        memoryItemStore.listByAccount(acct39eHua).items.filter((i) => i.status === 'active').length,
        0,
        'R31 「明天画，老师在背面签自己的名字」预期 active=0',
      );
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 40. Round-32 终审回归套件（P1-01 excluded_feedback 与 deleted_unheard 双路径合成键归并清理、P1-02 冲突投机预热禁写 T2 原文缓存、P1-03 更短异源重放禁覆盖已确认实播与禁复活已兑现承诺、P1-04 无动作分句禁跨句/无关句借时间锚点与 20点 vs 早上冲突）
  {
    const {
      areTimeScopesDisjoint,
      memoryItemStore,
      parseClauseTimeScope,
    } = await import('../src/memory-item-store.js');
    const { extractAndPersist } = await import('../src/memory-extractor.js');
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 40a-1. P1-01(R32) 反例 A: S1 无键落库并抽取承诺 -> T1 无 S1 经反馈代次进入 excluded_feedback -> T1+S1 重放必须清理原合成键 2 条对话并撤回承诺！
      const sn40a1 = 'BJP00399990000321001';
      const acct40a1 = `device-${sn40a1}`;
      deviceRegistryStore.add(sn40a1, 'r32-p101-fb-merge');
      deviceRegistryStore.setAccountId(sn40a1, acct40a1);
      profileStore.upsertBasics(acct40a1, { nickname: '小反', gender: '女孩' });

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'xiaoke',
                        content: '明天去公园滑冰',
                        due_text: '明天',
                        evidence: '我答应你明天去公园滑冰',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch;

      const room40a1 = `sn-${sn40a1}-1797332101`;
      const spec40a1 = 'spec-r32-fb-merge-1';
      const tk40a1 = `${room40a1}:1`;

      await app.request(`/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room40a1}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          spec_req_id: spec40a1,
          feedback_gen: 0,
          user_text: '我们去滑冰吧',
          assistant_text: '好的，我答应你明天去公园滑冰。',
          history: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(memoryItemStore.listActivePromises(acct40a1).length, 1);

      const g40a1 = armFeedback(acct40a1);
      const rFbTrunc40 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room40a1}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk40a1,
            user_text: '我们去滑冰吧',
            spoken_text: '',
            feedback_gen: g40a1,
          }),
        },
      );
      assert.equal(rFbTrunc40.status, 200);

      const rFbMerge40 = await app.request(
        `/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room40a1}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk40a1,
            spec_req_id: spec40a1,
            feedback_gen: 0,
            user_text: '我们去滑冰吧',
            assistant_text: '好的，我答应你明天去公园滑冰。',
            history: [],
          }),
        },
      );
      assert.equal(rFbMerge40.status, 200);
      assert.equal(conversationStore.isTurnExcludedFeedback(acct40a1, tk40a1), true);
      assert.equal(conversationStore.lookupSpecSettledTurnKey(acct40a1, spec40a1), tk40a1);
      assert.equal(conversationStore.list({ accountId: acct40a1, limit: 10 }).length, 0, 'P1-01(R32) A1: conversation 必须为 0');
      assert.equal(conversationStore.buildVerifiedMemoryWindow(acct40a1, 60).length, 0, 'P1-01(R32) A2: 可信记忆窗口必须为 0');
      assert.equal(memoryItemStore.listActivePromises(acct40a1).length, 0, 'P1-01(R32) A3: active 承诺数必须为 0');

      // 40a-2. P1-01(R32) 反例 B: S1 无键落库抽取 child 承诺 -> T1 无 S1 空播进入 deleted_unheard -> 补带 S1 空播归并后已删合成用户消息的 child 承诺必须撤回！
      const sn40a2 = 'BJP00399990000321002';
      const acct40a2 = `device-${sn40a2}`;
      deviceRegistryStore.add(sn40a2, 'r32-p101-unheard-merge');
      deviceRegistryStore.setAccountId(sn40a2, acct40a2);
      profileStore.upsertBasics(acct40a2, { nickname: '小泳', gender: '男孩' });

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'child',
                        content: '明天去游泳',
                        due_text: '明天',
                        evidence: '我答应明天去游泳',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch;

      const room40a2 = `sn-${sn40a2}-1797332102`;
      const spec40a2 = 'spec-r32-unheard-merge-1';
      const tk40a2 = `${room40a2}:1`;

      await app.request(`/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room40a2}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          spec_req_id: spec40a2,
          feedback_gen: 0,
          user_text: '我答应明天去游泳',
          assistant_text: '好呀！',
          history: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(memoryItemStore.listActivePromises(acct40a2).length, 1);

      await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room40a2}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk40a2,
          user_text: '我答应明天去游泳',
          spoken_text: '',
          feedback_gen: 0,
        }),
      });
      for (let rep = 0; rep < 2; rep += 1) {
        const rr = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room40a2}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk40a2,
              spec_req_id: spec40a2,
              user_text: '我答应明天去游泳',
              spoken_text: '',
              feedback_gen: 0,
            }),
          },
        );
        assert.equal(rr.status, 200);
      }
      assert.equal(conversationStore.list({ accountId: acct40a2, limit: 10 }).length, 0);
      assert.equal(
        memoryItemStore.listActivePromises(acct40a2).length,
        0,
        'P1-01(R32) B: 已物理删除的合成用户消息所绑定的 child 承诺必须撤回为 0',
      );

      // 40b. P1-02(R32): 冲突投机预热（S1 已结算于 T1，预热携带 S1 + T2）严禁写入任何关联 T2 的生成原文缓存！
      const sn40b = 'BJP00399990000322001';
      const acct40b = `device-${sn40b}`;
      deviceRegistryStore.add(sn40b, 'r32-p102-no-t2-poison');
      deviceRegistryStore.setAccountId(sn40b, acct40b);

      let stream40b = '好的。';
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(stream40b)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const room40b = `sn-${sn40b}-1797332201`;
      const tk40b1 = `${room40b}:1`;
      const tk40b2 = `${room40b}:2`;
      const spec40b = 'spec-r32-poison-1';
      const g1_40b = armFeedback(acct40b);

      const w40_1 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room40b}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec40b },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '小可总是卡顿' }], stream: true }),
      });
      await w40_1.text();

      await app.request(`/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room40b}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk40b1,
          spec_req_id: spec40b,
          feedback_gen: g1_40b,
          user_text: '小可总是卡顿',
          assistant_text: '好的。',
          history: [],
        }),
      });

      const baseNow40b = origDateNow();
      Date.now = () => baseNow40b + 301_000;
      try {
        const g2_40b = armFeedback(acct40b);
        stream40b = '好的，我答应你明天去公园滑冰。';
        const w40_2 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room40b}`, {
          method: 'POST',
          headers: {
            ...AUTH_HEADERS,
            'x-xiaoke-speculative': '1',
            'x-xiaoke-spec-id': spec40b,
            'x-xiaoke-turn-key': tk40b2,
          },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '小可总是卡顿' }], stream: true }),
        });
        await w40_2.text();
        assert.equal(peekFeedbackArmGen(acct40b), g2_40b);

        const truncT2 = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room40b}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk40b2,
              user_text: '讲海盗故事',
              spoken_text: '好的，',
              generated_text: '好的，从前有一艘海盗船。',
              allow_insert_if_missing: true,
              feedback_gen: 0,
            }),
          },
        );
        assert.equal(truncT2.status, 200);
        const asstT2 = conversationStore
          .list({ accountId: acct40b, limit: 10 })
          .find((m) => m.role === 'assistant' && m.turn_key === tk40b2);
        assert.ok(asstT2);
        assert.equal(
          asstT2.generated_text,
          '好的，从前有一艘海盗船。',
          'P1-02(R32): 冲突预热严禁污染 T2 的 generated_text',
        );
      } finally {
        Date.now = origDateNow;
      }

      // 40c. P1-03(R32): 更短的异源实播重放（「从前有一只小猫，」8 字 < 39 字海盗故事）严禁覆盖已确认实播，严禁递增 state_seq，严禁复活已兑现承诺！
      const sn40c = 'BJP00399990000323001';
      const acct40c = `device-${sn40c}`;
      deviceRegistryStore.add(sn40c, 'r32-p103-shorter-divergent');
      deviceRegistryStore.setAccountId(sn40c, acct40c);

      const pOriginProm = conversationStore.persistTurnByKey({
        accountId: acct40c,
        sessionId: 'rtc',
        turnKey: `sn-${sn40c}-1797332300:1`,
        userText: '周末讲海盗故事好不好',
        assistantText: '好的，我答应你周末讲海盗故事。',
      });
      memoryItemStore.addItems(acct40c, [
        {
          type: 'promise',
          content: '周末讲海盗故事',
          subject: 'xiaoke',
          due_text: '周末',
          source_role: 'assistant',
          source_quote: '我答应你周末讲海盗故事',
          source_msg_id: pOriginProm.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      const pirate40 = memoryItemStore.listActivePromises(acct40c)[0]!;
      assert.ok(pirate40);

      const pirateP40 = '从前有一艘海盗船，船长捡到一枚金币，带着大家上岛寻宝，终于在山洞里找到了宝藏。';
      let stream40c = `${pirateP40}故事结束`;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(stream40c)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const room40c = `sn-${sn40c}-1797332301`;
      const tk40c = `${room40c}:1`;
      const spec40c = 'spec-r32-shorter-cat';

      const cw40_1 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room40c}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec40c },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '讲海盗故事' }], stream: true }),
      });
      await cw40_1.text();

      const ct40_1 = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room40c}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk40c,
          spec_req_id: spec40c,
          user_text: '讲海盗故事',
          spoken_text: pirateP40,
          allow_insert_if_missing: true,
          feedback_gen: 0,
        }),
      });
      const jCt40_1 = (await ct40_1.json()) as { userId: string; assistantId: string };
      memoryItemStore.resolvePromisesByIds(acct40c, [pirate40.id], 'extractor', {
        userMsgId: jCt40_1.userId,
        assistantMsgId: jCt40_1.assistantId,
      });
      assert.equal(memoryItemStore.listActivePromises(acct40c).length, 0);

      stream40c = '从前有一只小猫，喜欢晒太阳。';
      const cw40_2 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room40c}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec40c },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '讲海盗故事' }], stream: true }),
      });
      await cw40_2.text();

      const ct40_2 = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room40c}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk40c,
          spec_req_id: spec40c,
          user_text: '讲海盗故事',
          spoken_text: '从前有一只小猫，',
          generated_text: '从前有一只小猫，喜欢晒太阳。',
          feedback_gen: 0,
        }),
      });
      assert.equal(ct40_2.status, 200);
      const jCt40_2 = (await ct40_2.json()) as {
        action: string;
        stateSeq: number;
        spokenChars: number;
        retractedMemory: number;
      };
      assert.equal(jCt40_2.action, 'unchanged', 'P1-03(R32): 更短异源重放 action 必须为 unchanged');
      assert.equal(jCt40_2.stateSeq, 1, 'P1-03(R32): stateSeq 必须保持 1');
      assert.equal(jCt40_2.spokenChars, [...pirateP40].length, 'P1-03(R32): 实播长度必须保持 39');
      assert.equal(jCt40_2.retractedMemory, 0, 'P1-03(R32): retractedMemory 必须为 0');
      assert.equal(memoryItemStore.listActivePromises(acct40c).length, 0, 'P1-03(R32): 原海盗承诺必须保持 resolved');
      const asst40c = conversationStore
        .list({ accountId: acct40c, limit: 10 })
        .find((m) => m.role === 'assistant' && m.turn_key === tk40c);
      assert.ok(asst40c);
      assert.equal(asst40c.text, pirateP40);
      assert.equal(asst40c.generated_text, `${pirateP40}故事结束`);

      // 40d. P1-04(R32): 无动作分句禁跨句/无关句借时间锚点（「我喜欢钢琴课。明天晴天。」）、明确冲突钟点与时段（「明天早上」vs「明天20点」）严格拒绝！
      assert.equal(
        areTimeScopesDisjoint(parseClauseTimeScope('明天早上'), parseClauseTimeScope('明天20点')),
        true,
        'P1-04(R32): 明天早上与明天20点必须严格互斥',
      );

      const r32TimeBorrowCases = [
        {
          cText: '明天有钢琴课',
          dText: '我喜欢钢琴课。明天晴天。',
          concern: { content: '钢琴课', due_text: '明天' },
        },
        {
          cText: '明天有钢琴课',
          dText: '我喜欢钢琴课，明天晴天',
          concern: { content: '钢琴课', due_text: '明天' },
        },
        {
          cText: '明天早上滑冰',
          dText: '明天20点滑冰',
          concern: { content: '滑冰', due_text: '明天早上' },
        },
      ];
      for (let idx = 0; idx < r32TimeBorrowCases.length; idx += 1) {
        const tc = r32TimeBorrowCases[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900003240${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r32-p104-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小准R32_${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973324${pad}1:1`;
        const tkD = `sn-${sn}-17973324${pad}2:1`;
        const pC = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkC,
          userText: tc.cText,
          assistantText: '好呀！',
        });
        const pD = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkD,
          userText: tc.dText,
          assistantText: '知道啦！',
        });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973324${pad}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: tc.cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      concerns: [tc.concern],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: tc.cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: tc.dText, id: pD.userMsgId },
            { role: 'assistant', content: '知道啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-04(R32) case#${idx} D=「${tc.dText}」预期 active=0，实际=${active.length}`);
      }
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 41. Round-33 终审回归套件（P1-01 异源空实播与共享4字前缀重放禁删改已确认实播、P1-02 半全角混用/40字旁白与首句TTS失败后句正常播放截断、P1-03 合成轮删除后恢复已失效 child 兑现证据、P1-04 钢琴课/数学课单字与20点精确钟点防借用、Section 三两项兼容性加固）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { extractAndPersist } = await import('../src/memory-extractor.js');
    const { armFeedback, peekFeedbackArmGen } = await import('../src/feedback-arm.js');
    const { profileStore } = await import('../src/profile-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    try {
      // 41a. P1-01(R33): 39 字海盗故事已确认实播且兑现承诺后，异源小猫故事携带空实播 `""` 或共享前缀 `"从前有一"` 均不得删除/覆盖实播或复活承诺！
      const sn41a = 'BJP00399990000331001';
      const acct41a = `device-${sn41a}`;
      deviceRegistryStore.add(sn41a, 'r33-p101-empty-and-shared4');
      deviceRegistryStore.setAccountId(sn41a, acct41a);

      const pOrig41a = conversationStore.persistTurnByKey({
        accountId: acct41a,
        sessionId: 'rtc',
        turnKey: `sn-${sn41a}-1797333100:1`,
        userText: '周末讲海盗故事好不好',
        assistantText: '好的，我答应你周末讲海盗故事。',
      });
      memoryItemStore.addItems(acct41a, [
        {
          type: 'promise',
          content: '周末讲海盗故事',
          subject: 'xiaoke',
          due_text: '周末',
          source_role: 'assistant',
          source_quote: '我答应你周末讲海盗故事',
          source_msg_id: pOrig41a.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      const prom41a = memoryItemStore.listActivePromises(acct41a)[0]!;
      assert.ok(prom41a);

      const pirateP41 = '从前有一艘海盗船，船长捡到一枚金币，带着大家上岛寻宝，终于在山洞里找到了宝藏。';
      let stream41a = `${pirateP41}故事结束`;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(stream41a)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      const room41a = `sn-${sn41a}-1797333101`;
      const tk41a = `${room41a}:1`;
      const spec41a = 'spec-r33-empty-cat';

      const w41_1 = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room41a}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec41a },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '讲海盗故事' }], stream: true }),
      });
      await w41_1.text();

      const t41_1 = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room41a}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk41a,
          spec_req_id: spec41a,
          user_text: '讲海盗故事',
          spoken_text: pirateP41,
          allow_insert_if_missing: true,
          feedback_gen: 0,
        }),
      });
      const jT41_1 = (await t41_1.json()) as { userId: string; assistantId: string };
      memoryItemStore.resolvePromisesByIds(acct41a, [prom41a.id], 'extractor', {
        userMsgId: jT41_1.userId,
        assistantMsgId: jT41_1.assistantId,
      });
      assert.equal(memoryItemStore.listActivePromises(acct41a).length, 0);

      for (const replaySpoken of ['', '从前有一']) {
        const tr = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room41a}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk41a,
              spec_req_id: spec41a,
              user_text: '讲海盗故事',
              spoken_text: replaySpoken,
              generated_text: '从前有一只小猫，喜欢晒太阳。',
              feedback_gen: 0,
            }),
          },
        );
        assert.equal(tr.status, 200);
        const jr = (await tr.json()) as {
          action: string;
          spokenChars: number;
          stateSeq: number;
          retractedMemory: number;
        };
        assert.equal(jr.action, 'unchanged', `P1-01(R33): spoken=${JSON.stringify(replaySpoken)} 必须为 unchanged`);
        assert.equal(jr.spokenChars, 39);
        assert.equal(jr.stateSeq, 1);
        assert.equal(jr.retractedMemory, 0);
        assert.equal(memoryItemStore.listActivePromises(acct41a).length, 0);
      }

      // 41b. P1-02(R33): 半全角混合括号 `(笑）`、>16 字长旁白 `（小可轻轻地拍了拍手然后露出了一个开心的笑容）` 及首句 TTS 合成失败仅播第二句，均必须成功截断并撤回未播承诺！
      const asidePrefixes = [
        '（笑）',
        '(笑）',
        '（小可轻轻地拍了拍手然后露出了一个开心的笑容）',
      ];
      for (let idx = 0; idx < asidePrefixes.length; idx += 1) {
        const aside = asidePrefixes[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900003320${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r33-p102-aside-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小旁${idx}`, gender: '女孩' });

        const rawModelReply = `${aside}好呀。我答应你明天去公园滑冰。`;
        globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
          const b = String(init?.body ?? '');
          if (b.includes('"stream":true')) {
            return new Response(
              `data: {"choices":[{"delta":{"content":${JSON.stringify(rawModelReply)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      promises: [
                        {
                          by: 'xiaoke',
                          content: '明天去公园滑冰',
                          due_text: '明天',
                          evidence: '我答应你明天去公园滑冰',
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        const room = `sn-${sn}-17973332${pad}`;
        const tk = `${room}:1`;
        const cRes = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room}`, {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天滑冰吗' }], stream: true }),
        });
        await cRes.text();
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(memoryItemStore.listActivePromises(acct).length, 1);

        const trRes = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '明天滑冰吗',
              spoken_text: '好呀。',
              generated_text: '好呀。我答应你明天去公园滑冰。',
              allow_insert_if_missing: true,
              feedback_gen: 0,
            }),
          },
        );
        assert.equal(trRes.status, 200);
        const jTr = (await trRes.json()) as { action: string };
        assert.equal(jTr.action, 'truncated', `P1-02(R33) aside=${aside} 必须正常 truncated`);
        assert.equal(memoryItemStore.listActivePromises(acct).length, 0, `P1-02(R33) aside=${aside} 未播承诺必须撤回为 0`);
      }

      // 首句 TTS 合成失败跳过，仅正常播放第二句「今天先好好休息吧。」-> 必须成功截断并撤回未播首句承诺
      const snSkipFirst = 'BJP00399990000332099';
      const acctSkipFirst = `device-${snSkipFirst}`;
      deviceRegistryStore.add(snSkipFirst, 'r33-p102-skip-s1');
      deviceRegistryStore.setAccountId(snSkipFirst, acctSkipFirst);
      const roomSkip = `sn-${snSkipFirst}-1797333299`;
      const tkSkip = `${roomSkip}:1`;
      const fullTwoSent = '我答应你明天去公园滑冰。今天先好好休息吧。';
      const pSkip = conversationStore.persistTurnByKey({
        accountId: acctSkipFirst,
        sessionId: 'rtc',
        turnKey: tkSkip,
        userText: '明天去滑冰吗',
        assistantText: fullTwoSent,
      });
      memoryItemStore.addItems(acctSkipFirst, [
        {
          type: 'promise',
          content: '明天去公园滑冰',
          subject: 'xiaoke',
          due_text: '明天',
          source_role: 'assistant',
          source_quote: '我答应你明天去公园滑冰',
          source_msg_id: pSkip.assistantMsgId,
          session_id: 'rtc',
        },
      ]);
      assert.equal(memoryItemStore.listActivePromises(acctSkipFirst).length, 1);

      const trSkip = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${roomSkip}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tkSkip,
            user_text: '明天去滑冰吗',
            spoken_text: '今天先好好休息吧。',
            generated_text: fullTwoSent,
            feedback_gen: 0,
          }),
        },
      );
      assert.equal(trSkip.status, 200);
      assert.equal(((await trSkip.json()) as { action: string }).action, 'truncated');
      assert.equal(memoryItemStore.listActivePromises(acctSkipFirst).length, 0, 'P1-02(R33): 首句未播承诺必须撤回为 0');

      // 41c. P1-03(R33): 合成轮 S1 兑现了 A 轮 child 承诺后，T1 空播归并删除 S1 的用户与助手兑现证据 -> 原 child 承诺必须恢复为 active！
      const sn41c = 'BJP00399990000333001';
      const acct41c = `device-${sn41c}`;
      deviceRegistryStore.add(sn41c, 'r33-p103-reopen-child');
      deviceRegistryStore.setAccountId(sn41c, acct41c);
      profileStore.upsertBasics(acct41c, { nickname: '小诺', gender: '男孩' });

      const pChildOrig = conversationStore.persistTurnByKey({
        accountId: acct41c,
        sessionId: 'rtc',
        turnKey: `sn-${sn41c}-1797333300:1`,
        userText: '我答应明天去滑冰',
        assistantText: '拉钩哦！',
      });
      memoryItemStore.addItems(acct41c, [
        {
          type: 'promise',
          content: '明天去滑冰',
          subject: 'child',
          due_text: '明天',
          source_role: 'user',
          source_quote: '我答应明天去滑冰',
          source_msg_id: pChildOrig.userMsgId,
          session_id: 'rtc',
        },
      ]);
      const childProm41c = memoryItemStore.listActivePromises(acct41c)[0]!;
      assert.ok(childProm41c);

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    resolved_promise_ids: ['p1'],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch;

      const room41c = `sn-${sn41c}-1797333301`;
      const spec41c = 'spec-r33-child-resolve';
      const tk41c = `${room41c}:1`;

      await app.request(`/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room41c}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          spec_req_id: spec41c,
          feedback_gen: 0,
          user_text: '我已经去滑冰回来啦',
          assistant_text: '真棒呀！',
          history: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(memoryItemStore.listActivePromises(acct41c).length, 0, 'Step 2: S1 兑现后 active 暂时为 0');

      await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room41c}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk41c,
          user_text: '我已经去滑冰回来啦',
          spoken_text: '',
          feedback_gen: 0,
        }),
      });
      await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room41c}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk41c,
          spec_req_id: spec41c,
          user_text: '我已经去滑冰回来啦',
          spoken_text: '',
          feedback_gen: 0,
        }),
      });
      assert.equal(
        memoryItemStore.listActivePromises(acct41c).length,
        1,
        'P1-03(R33): S1 用户与助手兑现证据均被删除后，原 A 轮 child 承诺必须恢复为 active',
      );

      // 41d. P1-04(R33): 钢琴课/数学课单字重叠与 20点 vs 晚上无钟点分句合并兜底全部 active === 0！
      const r33PianoCases = [
        { cText: '明天有钢琴课', dText: '我喜欢钢琴课，明天晴天', due: '明天' },
        { cText: '明天有钢琴课', dText: '我喜欢钢琴课，明天有数学课', due: '明天' },
        { cText: '明天有钢琴课', dText: '我喜欢钢琴课，明天有数学', due: '明天' },
        { cText: '明天有钢琴课', dText: '明天晴天，我喜欢钢琴课', due: '明天' },
        { cText: '明天有钢琴课', dText: '我喜欢钢琴课。明天有数学课', due: '明天' },
        { cText: '明天20点有钢琴课', dText: '明天晚上有钢琴课', due: '明天20点' },
        { cText: '明天20点有钢琴课', dText: '明天晚上有钢琴课，天气不错', due: '明天20点' },
        { cText: '明天20点有钢琴课', dText: '明天晚上有钢琴课。天气不错。', due: '明天20点' },
      ];
      for (let idx = 0; idx < r33PianoCases.length; idx += 1) {
        const tc = r33PianoCases[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900003340${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r33-p104-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小琴${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973334${pad}1:1`;
        const tkD = `sn-${sn}-17973334${pad}2:1`;
        const pC = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkC,
          userText: tc.cText,
          assistantText: '好呀！',
        });
        const pD = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkD,
          userText: tc.dText,
          assistantText: '知道啦！',
        });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973334${pad}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({ turn_key: tkC, user_text: tc.cText, spoken_text: '', retract_turn: true }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      concerns: [{ content: '钢琴课', due_text: tc.due }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: tc.cText, id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: tc.dText, id: pD.userMsgId },
            { role: 'assistant', content: '知道啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(active.length, 0, `P1-04(R33) case#${idx} D=「${tc.dText}」预期 active=0，实际=${active.length}`);
      }

      // 41e. Section 三兼容性双加固：(1) T1 已 excluded_feedback 后收到 T1+S1 retract_turn:true 亦必须清理合成轮对话与承诺；
      //                             (2) 非投机 /chat/completions 携带冲突 S1+T2 亦不得消费新代次或排除 T2！
      const sn41e = 'BJP00399990000335001';
      const acct41e = `device-${sn41e}`;
      deviceRegistryStore.add(sn41e, 'r33-sec3-compat');
      deviceRegistryStore.setAccountId(sn41e, acct41e);
      profileStore.upsertBasics(acct41e, { nickname: '小兼', gender: '女孩' });

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response('data: {"choices":[{"delta":{"content":"好的。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'xiaoke',
                        content: '明天去公园滑冰',
                        due_text: '明天',
                        evidence: '我答应你明天去公园滑冰',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const room41e = `sn-${sn41e}-1797333501`;
      const spec41e = 'spec-r33-fb-retract';
      const tk41e1 = `${room41e}:1`;
      const tk41e2 = `${room41e}:2`;

      await app.request(`/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room41e}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          spec_req_id: spec41e,
          feedback_gen: 0,
          user_text: '我们去滑冰吧',
          assistant_text: '好的，我答应你明天去公园滑冰。',
          history: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(memoryItemStore.listActivePromises(acct41e).length, 1);

      const g41e1 = armFeedback(acct41e);
      await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room41e}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk41e1,
          user_text: '我们去滑冰吧',
          spoken_text: '',
          feedback_gen: g41e1,
        }),
      });

      await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room41e}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk41e1,
          spec_req_id: spec41e,
          user_text: '我们去滑冰吧',
          spoken_text: '',
          retract_turn: true,
        }),
      });
      assert.equal(conversationStore.list({ accountId: acct41e, limit: 10 }).length, 0);
      assert.equal(memoryItemStore.listActivePromises(acct41e).length, 0);

      const g41e2 = armFeedback(acct41e);
      const nonSpecConflict = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room41e}`,
        {
          method: 'POST',
          headers: {
            ...AUTH_HEADERS,
            'x-xiaoke-spec-id': spec41e,
            'x-xiaoke-turn-key': tk41e2,
          },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '普通非投机请求' }], stream: true }),
        },
      );
      await nonSpecConflict.text();
      assert.equal(peekFeedbackArmGen(acct41e), g41e2);
      assert.equal(conversationStore.isTurnExcludedFeedback(acct41e, tk41e2), false);
    } finally {
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
    }
  }

  // 42. Round-34 终审回归套件（P1-01 中间句 TTS 合成失败/半句失败非连续实播截断与短词凑句防伪、P1-02 searchClaimFilter 改写 SSE 流双血统截断/0字删除、P1-03 偏好/最爱/习惯/对比分句禁借用前句精确钟点与正向保真）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');
    const { configStore } = await import('../src/config-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const prevSearchEnabled = process.env.SEARCH_ENABLED;
    const prevSearchTaskDb = process.env.SEARCH_TASK_DB_PATH;
    const prevSearchWorkerAcct = process.env.SEARCH_WORKER_ACCOUNT_ID;
    const prevSearchDomains = process.env.SEARCH_ALLOWED_DOMAINS;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    const savedSearchFlags = ['enabled', 'scope', 'allowlist', 'exclusions'].map((k) => ({
      key: `p003.search.${k}`,
      prev: configStore.getFlag(`p003.search.${k}`)?.value ?? null,
    }));

    try {
      // 42a. P1-01(R34): 中间 TTS 分句合成失败（S1 + S3 非连续子序列，以及 S1 + prefix(S2) + S3 半句失败续播）均必须精确截断并撤回中间未播完承诺，同时阻断异源短词凑句重放！
      const sn42a = 'BJP00399990000341001';
      const acct42a = `device-${sn42a}`;
      deviceRegistryStore.add(sn42a, 'r34-p101-mid-tts-fail');
      deviceRegistryStore.setAccountId(sn42a, acct42a);
      profileStore.upsertBasics(acct42a, { nickname: '小中', gender: '男孩' });

      const fullMid42a = '今天在学校过得怎么样呀。我答应你明天去公园滑冰。今天先好好休息吧。';
      const spokenMidSkip42a = '今天在学校过得怎么样呀。今天先好好休息吧。';
      const spokenMidPart42a = '今天在学校过得怎么样呀。我答应今天先好好休息吧。';
      const fullAdv42a = '好的，我答应你明天去公园滑冰。今天先好好休息吧。';
      let curStream42a = fullMid42a;

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(curStream42a)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'xiaoke',
                        content: '明天去公园滑冰',
                        due_text: '明天',
                        evidence: '我答应你明天去公园滑冰',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      // Case 1: S1 + S3（中间 S2 整句 0 字节合成失败）
      const room42a1 = `sn-${sn42a}-1797334101`;
      const tk42a1 = `${room42a1}:1`;
      const chat42a1 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room42a1}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk42a1 },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去滑冰吗' }], stream: true }),
        },
      );
      assert.equal(chat42a1.status, 200);
      await chat42a1.text();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(memoryItemStore.listActivePromises(acct42a).length, 1);

      const tr42a1 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room42a1}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk42a1,
            user_text: '明天去滑冰吗',
            spoken_text: spokenMidSkip42a,
            generated_text: fullMid42a,
            feedback_gen: 0,
          }),
        },
      );
      assert.equal(tr42a1.status, 200);
      const j42a1 = (await tr42a1.json()) as {
        action: string;
        spokenChars: number;
        stateSeq: number;
        retractedMemory: number;
      };
      assert.equal(j42a1.action, 'truncated', 'P1-01(R34): 中间句 TTS 失败 S1+S3 必须识别为同源 truncated');
      assert.equal(j42a1.spokenChars, [...spokenMidSkip42a].length);
      assert.equal(j42a1.stateSeq, 1);
      assert.equal(j42a1.retractedMemory, 1);
      assert.equal(memoryItemStore.listActivePromises(acct42a).length, 0);
      const asst42a1 = conversationStore
        .list({ accountId: acct42a, limit: 10 })
        .find((m) => m.role === 'assistant' && m.turn_key === tk42a1);
      assert.ok(asst42a1);
      assert.equal(asst42a1.text, spokenMidSkip42a);
      assert.equal(asst42a1.generated_text, fullMid42a);

      // Case 2: S1 + prefix(S2) + S3（中间句播了半句无标点后报错，续播 S3）
      const sn42a2 = 'BJP00399990000341002';
      const acct42a2 = `device-${sn42a2}`;
      deviceRegistryStore.add(sn42a2, 'r34-p101-mid-partial');
      deviceRegistryStore.setAccountId(sn42a2, acct42a2);
      profileStore.upsertBasics(acct42a2, { nickname: '小半', gender: '女孩' });
      const room42a2 = `sn-${sn42a2}-1797334102`;
      const tk42a2 = `${room42a2}:1`;
      const chat42a2 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room42a2}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk42a2 },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去滑冰吗' }], stream: true }),
        },
      );
      await chat42a2.text();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(memoryItemStore.listActivePromises(acct42a2).length, 1);

      const tr42a2 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room42a2}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk42a2,
            user_text: '明天去滑冰吗',
            spoken_text: spokenMidPart42a,
            generated_text: fullMid42a,
            feedback_gen: 0,
          }),
        },
      );
      const j42a2 = (await tr42a2.json()) as { action: string; retractedMemory: number };
      assert.equal(j42a2.action, 'truncated');
      assert.equal(j42a2.retractedMemory, 1);
      assert.equal(memoryItemStore.listActivePromises(acct42a2).length, 0);

      // Case 3: 对抗反例「好的，明天滑冰吧。」严禁借碎片子词误判为「好的，我答应你明天去公园滑冰。今天先好好休息吧。」的分句子序列！
      const sn42a3 = 'BJP00399990000341003';
      const acct42a3 = `device-${sn42a3}`;
      deviceRegistryStore.add(sn42a3, 'r34-p101-adv-frag');
      deviceRegistryStore.setAccountId(sn42a3, acct42a3);
      profileStore.upsertBasics(acct42a3, { nickname: '小防', gender: '男孩' });
      curStream42a = fullAdv42a;
      const room42a3 = `sn-${sn42a3}-1797334103`;
      const tk42a3 = `${room42a3}:1`;
      const chat42a3 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room42a3}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk42a3 },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去滑冰吗' }], stream: true }),
        },
      );
      await chat42a3.text();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(memoryItemStore.listActivePromises(acct42a3).length, 1);

      const tr42a3 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room42a3}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk42a3,
            user_text: '明天去滑冰吗',
            spoken_text: '好的，明天滑冰吧。',
            generated_text: '好的，明天滑冰吧。',
            feedback_gen: 0,
          }),
        },
      );
      const j42a3 = (await tr42a3.json()) as { action: string; retractedMemory: number };
      assert.equal(j42a3.action, 'unchanged', 'P1-01(R34): 异源碎片凑词重放必须保持 unchanged');
      assert.equal(j42a3.retractedMemory, 0);
      assert.equal(memoryItemStore.listActivePromises(acct42a3).length, 1);

      // 42b. P1-02(R34): 搜索白名单开启时 searchClaimFilter 改写 SSE 输出后，Worker 回报真实 SSE generated_text 做截断或 0 字删除均必须 100% 生效！
      const sn42b1 = 'BJP00399990000342001';
      const acct42b1 = `device-${sn42b1}`;
      const sn42b2 = 'BJP00399990000342002';
      const acct42b2 = `device-${sn42b2}`;
      const sn42b3 = 'BJP00399990000342003';
      const acct42b3 = `device-${sn42b3}`;
      for (const [sn, acct, nick] of [
        [sn42b1, acct42b1, '小搜一'],
        [sn42b2, acct42b2, '小搜二'],
        [sn42b3, acct42b3, '小搜三'],
      ] as const) {
        deviceRegistryStore.add(sn, `r34-p102-${sn.slice(-1)}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: nick, gender: '男孩' });
      }

      process.env.SEARCH_ENABLED = '1';
      process.env.SEARCH_TASK_DB_PATH = `${tmp}/search-tasks-r34.db`;
      process.env.SEARCH_WORKER_ACCOUNT_ID = 'search-worker-r34';
      process.env.SEARCH_ALLOWED_DOMAINS = 'weather.com.cn';
      configStore.setFlag('p003.search.enabled', '1', 'r34-test');
      configStore.setFlag('p003.search.scope', 'allowlist', 'r34-test');
      configStore.setFlag('p003.search.allowlist', JSON.stringify([sn42b1, sn42b2, sn42b3]), 'r34-test');
      configStore.setFlag('p003.search.exclusions', '[]', 'r34-test');

      const rawClaimStream = '我帮你查一下。我答应你明天去公园滑冰。今天先好好休息吧。';
      const rewrittenPromptPrefix = '要查询资料，请说“帮我查一下”，再加上具体问题。';
      const rewrittenSseFull = `${rewrittenPromptPrefix}我答应你明天去公园滑冰。今天先好好休息吧。`;

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(rawClaimStream)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'xiaoke',
                        content: '明天去公园滑冰',
                        due_text: '明天',
                        evidence: '我答应你明天去公园滑冰',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      // Case 1: 普通流 + searchClaimFilter 改写 + Worker 播完改写首句后打断（spoken_text = rewrittenPromptPrefix）
      const room42b1 = `sn-${sn42b1}-1797334201`;
      const tk42b1 = `${room42b1}:1`;
      const chat42b1 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room42b1}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk42b1 },
          body: JSON.stringify({
            model: 'xiaoke-ark',
            messages: [{ role: 'user', content: '天气怎么样，明天去滑冰吗' }],
            stream: true,
          }),
        },
      );
      assert.equal(chat42b1.status, 200);
      const sseBody42b1 = await chat42b1.text();
      assert.ok(sseBody42b1.includes('要查询资料'), 'searchClaimFilter 必须已在 SSE 中生效改写');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(memoryItemStore.listActivePromises(acct42b1).length, 1);

      const tr42b1 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room42b1}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk42b1,
            user_text: '天气怎么样，明天去滑冰吗',
            spoken_text: rewrittenPromptPrefix,
            generated_text: rewrittenSseFull,
            feedback_gen: 0,
          }),
        },
      );
      assert.equal(tr42b1.status, 200);
      const j42b1 = (await tr42b1.json()) as { action: string; retractedMemory: number };
      assert.equal(j42b1.action, 'truncated', 'P1-02(R34) Case 1: searchClaimFilter 改写流截断必须成功');
      assert.equal(j42b1.retractedMemory, 1);
      assert.equal(memoryItemStore.listActivePromises(acct42b1).length, 0);

      // Case 2: 普通流 + searchClaimFilter 改写 + Worker 0 字未播打断（spoken_text = ""）
      const room42b2 = `sn-${sn42b2}-1797334202`;
      const tk42b2 = `${room42b2}:1`;
      const chat42b2 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room42b2}`,
        {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk42b2 },
          body: JSON.stringify({
            model: 'xiaoke-ark',
            messages: [{ role: 'user', content: '天气怎么样，明天去滑冰吗' }],
            stream: true,
          }),
        },
      );
      await chat42b2.text();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(memoryItemStore.listActivePromises(acct42b2).length, 1);

      const tr42b2 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room42b2}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk42b2,
            user_text: '天气怎么样，明天去滑冰吗',
            spoken_text: '',
            generated_text: rewrittenSseFull,
            feedback_gen: 0,
          }),
        },
      );
      assert.equal(tr42b2.status, 200);
      const j42b2 = (await tr42b2.json()) as { action: string; retractedMemory: number };
      assert.equal(j42b2.action, 'deleted_unheard', 'P1-02(R34) Case 2: searchClaimFilter 改写流 0 字删除必须成功');
      assert.equal(j42b2.retractedMemory, 1);
      assert.equal(memoryItemStore.listActivePromises(acct42b2).length, 0);

      // Case 3: 投机流（x-xiaoke-speculative: 1 + x-xiaoke-spec-id）+ searchClaimFilter 改写 + speculative-persist + spoken-truncate
      const room42b3 = `sn-${sn42b3}-1797334203`;
      const spec42b3 = 'spec-r34-claim-filter';
      const tk42b3 = `${room42b3}:1`;
      const specChat42b3 = await app.request(
        `/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room42b3}`,
        {
          method: 'POST',
          headers: {
            ...AUTH_HEADERS,
            'x-xiaoke-speculative': '1',
            'x-xiaoke-spec-id': spec42b3,
          },
          body: JSON.stringify({
            model: 'xiaoke-ark',
            messages: [{ role: 'user', content: '天气怎么样，明天去滑冰吗' }],
            stream: true,
          }),
        },
      );
      await specChat42b3.text();
      await app.request(`/v1/internal/speculative-persist?token=${encodeURIComponent(workerToken)}&room=${room42b3}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk42b3,
          spec_req_id: spec42b3,
          feedback_gen: 0,
          user_text: '天气怎么样，明天去滑冰吗',
          assistant_text: rewrittenSseFull,
          generated_text: rewrittenSseFull,
          history: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(memoryItemStore.listActivePromises(acct42b3).length, 1);

      const tr42b3 = await app.request(
        `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room42b3}`,
        {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            turn_key: tk42b3,
            spec_req_id: spec42b3,
            user_text: '天气怎么样，明天去滑冰吗',
            spoken_text: rewrittenPromptPrefix,
            generated_text: rewrittenSseFull,
            feedback_gen: 0,
          }),
        },
      );
      const j42b3 = (await tr42b3.json()) as { action: string; retractedMemory: number };
      assert.equal(j42b3.action, 'truncated', 'P1-02(R34) Case 3: 投机改写流截断必须成功');
      assert.equal(j42b3.retractedMemory, 1);
      assert.equal(memoryItemStore.listActivePromises(acct42b3).length, 0);

      // 42c. P1-03(R34): 无日期偏好/最爱/习惯/对比分句严禁从前句「明天20点有数学课」借用日期与精确钟点，同时真实「明天20点有钢琴课」正向保持 active === 1！
      const r34PianoCases: Array<{ dText: string; expectedActive: number }> = [
        { dText: '明天20点有数学课，我喜欢钢琴课', expectedActive: 0 },
        { dText: '明天20点有数学课，我更喜欢钢琴课', expectedActive: 0 },
        { dText: '明天20点有数学课，我也喜欢钢琴课', expectedActive: 0 },
        { dText: '明天20点有数学课，我一直都喜欢钢琴课', expectedActive: 0 },
        { dText: '明天20点有数学课，钢琴课是我的最爱', expectedActive: 0 },
        { dText: '明天20点有数学课。我更喜欢钢琴课', expectedActive: 0 },
        { dText: '明天20点有数学课但我更喜欢钢琴课', expectedActive: 0 },
        { dText: '比起明天20点的数学课我更喜欢钢琴课', expectedActive: 0 },
        { dText: '明天20点有数学课，平时也有钢琴课', expectedActive: 0 },
        { dText: '明天20点有钢琴课', expectedActive: 1 },
        { dText: '明天20点有我最喜欢的钢琴课', expectedActive: 1 },
      ];
      for (let idx = 0; idx < r34PianoCases.length; idx += 1) {
        const tc = r34PianoCases[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900003430${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r34-p103-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小雅${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973343${pad}1:1`;
        const tkD = `sn-${sn}-17973343${pad}2:1`;
        const pC = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkC,
          userText: '明天20点有钢琴课',
          assistantText: '好呀！',
        });
        const pD = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkD,
          userText: tc.dText,
          assistantText: '知道啦！',
        });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973343${pad}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({
                  turn_key: tkC,
                  user_text: '明天20点有钢琴课',
                  spoken_text: '',
                  retract_turn: true,
                }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      concerns: [{ content: '钢琴课', due_text: '明天20点' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '明天20点有钢琴课', id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: tc.dText, id: pD.userMsgId },
            { role: 'assistant', content: '知道啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(
          active.length,
          tc.expectedActive,
          `P1-03(R34) case#${idx} D=「${tc.dText}」预期 active=${tc.expectedActive}，实际=${active.length}`,
        );
      }
    } finally {
      for (const { key, prev } of savedSearchFlags) {
        const def = key.endsWith('allowlist') || key.endsWith('exclusions') ? '[]' : '';
        configStore.setFlag(key, prev ?? def, 'r34-restore');
      }
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
      if (prevSearchEnabled === undefined) delete process.env.SEARCH_ENABLED;
      else process.env.SEARCH_ENABLED = prevSearchEnabled;
      if (prevSearchTaskDb === undefined) delete process.env.SEARCH_TASK_DB_PATH;
      else process.env.SEARCH_TASK_DB_PATH = prevSearchTaskDb;
      if (prevSearchWorkerAcct === undefined) delete process.env.SEARCH_WORKER_ACCOUNT_ID;
      else process.env.SEARCH_WORKER_ACCOUNT_ID = prevSearchWorkerAcct;
      if (prevSearchDomains === undefined) delete process.env.SEARCH_ALLOWED_DOMAINS;
      else process.env.SEARCH_ALLOWED_DOMAINS = prevSearchDomains;
    }
  }

  // 43. Round-35 终审回归套件（完整覆盖第 34 轮 Codex 终审全部 8 项 P1 对抗复现与正负向控制）
  {
    const { memoryItemStore } = await import('../src/memory-item-store.js');
    const { extractAndPersist } = await import('../src/memory-extractor.js');
    const { profileStore } = await import('../src/profile-store.js');
    const { configStore } = await import('../src/config-store.js');

    const prevProvider = process.env.LLM_PROVIDER;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    const prevSearchEnabled = process.env.SEARCH_ENABLED;
    const prevSearchTaskDb = process.env.SEARCH_TASK_DB_PATH;
    const prevSearchWorkerAcct = process.env.SEARCH_WORKER_ACCOUNT_ID;
    const prevSearchDomains = process.env.SEARCH_ALLOWED_DOMAINS;
    const origFetch = globalThis.fetch;
    process.env.LLM_PROVIDER = 'deepseek';
    process.env.DEEPSEEK_API_KEY = 'mock-key';

    const savedSearchFlags43 = ['enabled', 'scope', 'allowlist', 'exclusions'].map((k) => ({
      key: `p003.search.${k}`,
      prev: configStore.getFlag(`p003.search.${k}`)?.value ?? null,
    }));

    try {
      // 43a. P1-01(R35): 半句失败续播遇到重叠前缀（「我答应你明天去公园滑冰」仅播「我答应」，后句为「你先好好休息吧。」拼接出重叠字「你」）必须回溯命中合法切分！
      const sn43a = 'BJP00399990000351001';
      const acct43a = `device-${sn43a}`;
      deviceRegistryStore.add(sn43a, 'r35-p101-overlap-backtrack');
      deviceRegistryStore.setAccountId(sn43a, acct43a);
      profileStore.upsertBasics(acct43a, { nickname: '小溯', gender: '男孩' });

      const gen43a = '今天在学校过得怎么样呀。我答应你明天去公园滑冰。你先好好休息吧。';
      const spk43a = '今天在学校过得怎么样呀。我答应你先好好休息吧。';

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(gen43a)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'xiaoke',
                        content: '明天去公园滑冰',
                        due_text: '明天',
                        evidence: '我答应你明天去公园滑冰',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const room43a = `sn-${sn43a}-1797335101`;
      const tk43a = `${room43a}:1`;
      const chat43a = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room43a}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk43a },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去滑冰吗' }], stream: true }),
      });
      await chat43a.text();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(memoryItemStore.listActivePromises(acct43a).length, 1);

      const tr43a = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room43a}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk43a,
          user_text: '明天去滑冰吗',
          spoken_text: spk43a,
          generated_text: gen43a,
          feedback_gen: 0,
        }),
      });
      const j43a = (await tr43a.json()) as { action: string; retractedMemory: number };
      assert.equal(j43a.action, 'truncated', 'P1-01(R35): 重叠前缀回溯切分必须返回 truncated');
      assert.equal(j43a.retractedMemory, 1);
      assert.equal(memoryItemStore.listActivePromises(acct43a).length, 0);

      // 43b. P1-02(R35): 未结算投机轮 B 的 spec_req_id 携带普通轮 A 的 turn_key 发起 spoken-truncate（空串或改写文本）严禁删改 A 或撤回 A 的承诺！
      const sn43b = 'BJP00399990000352001';
      const acct43b = `device-${sn43b}`;
      const sn43c = 'BJP00399990000353001';
      const acct43c = `device-${sn43c}`;
      const sn43c2 = 'BJP00399990000353002';
      const acct43c2 = `device-${sn43c2}`;
      for (const [sn, acct, nick] of [
        [sn43b, acct43b, '小隔'],
        [sn43c, acct43c, '小锁一'],
        [sn43c2, acct43c2, '小锁二'],
      ] as const) {
        deviceRegistryStore.add(sn, `r35-${sn.slice(-4)}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: nick, gender: '女孩' });
      }

      process.env.SEARCH_ENABLED = '1';
      process.env.SEARCH_TASK_DB_PATH = `${tmp}/search-tasks-r35.db`;
      process.env.SEARCH_WORKER_ACCOUNT_ID = 'search-worker-r35';
      process.env.SEARCH_ALLOWED_DOMAINS = 'weather.com.cn';
      configStore.setFlag('p003.search.enabled', '1', 'r35-test');
      configStore.setFlag('p003.search.scope', 'allowlist', 'r35-test');
      configStore.setFlag('p003.search.allowlist', JSON.stringify([sn43b, sn43c, sn43c2]), 'r35-test');
      configStore.setFlag('p003.search.exclusions', '[]', 'r35-test');

      const turnAText = '小猫在睡觉。我答应你明天去公园滑冰。';
      const turnBRaw = '我帮你查一下。今天有雨。';
      const turnBRewritten = '要查询资料，请说“帮我查一下”，再加上具体问题。今天有雨。';
      let streamReply43b = turnAText;

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(streamReply43b)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'xiaoke',
                        content: '明天去公园滑冰',
                        due_text: '明天',
                        evidence: '我答应你明天去公园滑冰',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const room43b = `sn-${sn43b}-1797335201`;
      const tk43bA = `${room43b}:1`;
      const chat43bA = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room43b}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk43bA },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '小猫在干嘛' }], stream: true }),
      });
      await chat43bA.text();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(memoryItemStore.listActivePromises(acct43b).length, 1);

      // 发起未结算的投机轮 B
      streamReply43b = turnBRaw;
      const spec43bB = 'spec-r35-unsettled-b';
      const specChat43bB = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room43b}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-speculative': '1', 'x-xiaoke-spec-id': spec43bB },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '今天天气怎么样' }], stream: true }),
      });
      await specChat43bB.text();

      for (const badSpoken of ['', '要查询资料']) {
        const crossTr = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room43b}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk43bA,
              spec_req_id: spec43bB,
              user_text: '今天天气怎么样',
              spoken_text: badSpoken,
              generated_text: turnBRewritten,
              feedback_gen: 0,
            }),
          },
        );
        assert.equal(crossTr.status, 200);
        const jCross = (await crossTr.json()) as { action: string; retractedMemory: number };
        assert.equal(jCross.action, 'unchanged', `P1-02(R35): 携带异轮未结算 specB (${badSpoken}) 必须拒绝为 unchanged`);
        assert.equal(jCross.retractedMemory, 0);
      }
      assert.equal(memoryItemStore.listActivePromises(acct43b).length, 1, 'P1-02(R35): 普通轮 A 承诺必须完整保留');
      const asst43bA = conversationStore
        .list({ accountId: acct43b, limit: 10 })
        .find((m) => m.role === 'assistant' && m.turn_key === tk43bA);
      assert.ok(asst43bA);
      assert.equal(asst43bA.text, turnAText, 'P1-02(R35): 普通轮 A 助手文本必须毫发无损');

      // 43c. P1-03(R35): 服务端流式生成已锁定（onDelta 已执行、onDone 尚未落库）期间，异源空实播或异源文本抢先上报严禁抢占终态！
      const runPausedStreamProbe = async (
        sn: string,
        acct: string,
        roomSuffix: string,
        alienSpoken: string,
      ): Promise<void> => {
        let releaseStreamDone!: () => void;
        let signalDeltaSent!: () => void;
        const deltaSentPromise = new Promise<void>((resolve) => {
          signalDeltaSent = resolve;
        });
        const holdDonePromise = new Promise<void>((resolve) => {
          releaseStreamDone = resolve;
        });

        const enc = new TextEncoder();
        globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
          const b = String(init?.body ?? '');
          if (b.includes('"stream":true')) {
            const rs = new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(
                  enc.encode(
                    `data: {"choices":[{"delta":{"content":${JSON.stringify(turnBRaw)}},"finish_reason":null}]}\n\n`,
                  ),
                );
                signalDeltaSent();
                await holdDonePromise;
                controller.enqueue(enc.encode('data: [DONE]\n\n'));
                controller.close();
              },
            });
            return new Response(rs, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{}' } }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        const room = `sn-${sn}-${roomSuffix}`;
        const tk = `${room}:1`;
        const chatPromise = app
          .request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room}`, {
            method: 'POST',
            headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk },
            body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '今天天气怎么样' }], stream: true }),
          })
          .then((res) => res.text());

        await deltaSentPromise;
        await new Promise((r) => setTimeout(r, 30));

        const alienTr = await app.request(
          `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room}`,
          {
            method: 'POST',
            headers: AUTH_HEADERS,
            body: JSON.stringify({
              turn_key: tk,
              user_text: '今天天气怎么样',
              spoken_text: alienSpoken,
              generated_text: turnAText,
              allow_insert_if_missing: Boolean(alienSpoken),
              feedback_gen: 0,
            }),
          },
        );
        const jAlien = (await alienTr.json()) as { action: string };
        assert.equal(jAlien.action, 'unchanged', `P1-03(R35): onDelta 锁定期间异源抢占 (${alienSpoken}) 必须返回 unchanged`);

        releaseStreamDone();
        await chatPromise;
        await new Promise((r) => setTimeout(r, 60));

        const finalAsst = conversationStore
          .list({ accountId: acct, limit: 10 })
          .find((m) => m.role === 'assistant' && m.turn_key === tk);
        assert.ok(finalAsst, `P1-03(R35): 正常 onDone 后助手历史不得被异源 (${alienSpoken}) 抹空`);
        assert.equal(finalAsst.text, turnBRewritten, 'P1-03(R35): 正常 onDone 后必须保留真实服务端回复');
      };

      await runPausedStreamProbe(sn43c, acct43c, '1797335301', '');
      await runPausedStreamProbe(sn43c2, acct43c2, '1797335302', '小猫在睡觉。');

      // 43d. P1-04 & P1-05(R35): 偏好动词支配「去上钢琴课/上钢琴课」及无逗号转折词「可」一律 active=0；定语修饰语「我一直都喜欢的/从小就喜欢的钢琴课」在排期谓词「有」下必须保持 active=1！
      const r35ClauseMatrix: Array<{ dText: string; expectedActive: number }> = [
        { dText: '明天20点有数学课，我更喜欢去上钢琴课', expectedActive: 0 },
        { dText: '明天20点有数学课，我讨厌上钢琴课', expectedActive: 0 },
        { dText: '明天20点有数学课可我更喜欢钢琴课', expectedActive: 0 },
        { dText: '明天20点有数学课，钢琴课是我一直都喜欢的课', expectedActive: 0 },
        { dText: '明天20点有我一直都喜欢的钢琴课', expectedActive: 1 },
        { dText: '明天20点有我从小就喜欢的钢琴课', expectedActive: 1 },
      ];
      for (let idx = 0; idx < r35ClauseMatrix.length; idx += 1) {
        const tc = r35ClauseMatrix[idx]!;
        const pad = String(idx).padStart(2, '0');
        const sn = `BJP003999900003540${pad}`;
        const acct = `device-${sn}`;
        deviceRegistryStore.add(sn, `r35-p104-105-${pad}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: `小辨${idx}`, gender: '女孩' });

        const tkC = `sn-${sn}-17973354${pad}1:1`;
        const tkD = `sn-${sn}-17973354${pad}2:1`;
        const pC = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkC,
          userText: '明天20点有钢琴课',
          assistantText: '好呀！',
        });
        const pD = conversationStore.persistTurnByKey({
          accountId: acct,
          sessionId: 'rtc',
          turnKey: tkD,
          userText: tc.dText,
          assistantText: '知道啦！',
        });

        let flightDone = false;
        globalThis.fetch = (async () => {
          if (!flightDone) {
            flightDone = true;
            await app.request(
              `/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=sn-${sn}-17973354${pad}1`,
              {
                method: 'POST',
                headers: AUTH_HEADERS,
                body: JSON.stringify({
                  turn_key: tkC,
                  user_text: '明天20点有钢琴课',
                  spoken_text: '',
                  retract_turn: true,
                }),
              },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      concerns: [{ content: '钢琴课', due_text: '明天20点' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch;

        await extractAndPersist(
          acct,
          [
            { role: 'user', content: '明天20点有钢琴课', id: pC.userMsgId },
            { role: 'assistant', content: '好呀！', id: pC.assistantMsgId },
            { role: 'user', content: tc.dText, id: pD.userMsgId },
            { role: 'assistant', content: '知道啦！', id: pD.assistantMsgId },
          ],
          'rtc',
          { reason: 'turn' },
        );
        const active = memoryItemStore.listByAccount(acct).items.filter((i) => i.status === 'active');
        assert.equal(
          active.length,
          tc.expectedActive,
          `P1-04/05(R35) case#${idx} D=「${tc.dText}」预期 active=${tc.expectedActive}，实际=${active.length}`,
        );
      }

      // 43e. P1-06(R35): 非连续实播中首句以逗号结尾、中间句跳过、无句号末句承诺已完整播出时，严禁误撤回活跃承诺！
      const sn43e = 'BJP00399990000356001';
      const acct43e = `device-${sn43e}`;
      deviceRegistryStore.add(sn43e, 'r35-p106-comma-tail-promise');
      deviceRegistryStore.setAccountId(sn43e, acct43e);
      profileStore.upsertBasics(acct43e, { nickname: '小逗', gender: '男孩' });

      const gen43e = '今天玩得真开心，回家要好好休息。我答应你明天去公园滑冰';
      const spk43e = '今天玩得真开心，我答应你明天去公园滑冰';

      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(gen43e)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    promises: [
                      {
                        by: 'xiaoke',
                        content: '明天去公园滑冰',
                        due_text: '明天',
                        evidence: '我答应你明天去公园滑冰',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const room43e = `sn-${sn43e}-1797335601`;
      const tk43e = `${room43e}:1`;
      const chat43e = await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room43e}`, {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk43e },
        body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天去滑冰吗' }], stream: true }),
      });
      await chat43e.text();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(memoryItemStore.listActivePromises(acct43e).length, 1);

      const tr43e = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room43e}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk43e,
          user_text: '明天去滑冰吗',
          spoken_text: spk43e,
          generated_text: gen43e,
          feedback_gen: 0,
        }),
      });
      const j43e = (await tr43e.json()) as { action: string; retractedMemory: number };
      assert.equal(j43e.action, 'truncated');
      assert.equal(j43e.retractedMemory, 0, 'P1-06(R35): 已完整播出的无句号末句承诺不得被误撤回');
      assert.equal(memoryItemStore.listActivePromises(acct43e).length, 1);

      // 43f. P1-07 & P1-08(R35):
      // (1) Rust LeadingFillerStripper 剥离「好的，」后上报去承接词 generated_text 必须被 Brain 接受截断；
      // (2) Rust Segmenter 按「～ / ~」切句跳过中间句必须被 Brain 接受截断；
      // (3) 篡改否定前缀「我不答应你明天滑冰」->「答应你明天滑冰」必须严格拒绝为 unchanged！
      const sn43f1 = 'BJP00399990000357001';
      const acct43f1 = `device-${sn43f1}`;
      const sn43f2 = 'BJP00399990000358001';
      const acct43f2 = `device-${sn43f2}`;
      const sn43f3 = 'BJP00399990000358002';
      const acct43f3 = `device-${sn43f3}`;
      for (const [sn, acct, nick] of [
        [sn43f1, acct43f1, '小承'],
        [sn43f2, acct43f2, '小波'],
        [sn43f3, acct43f3, '小否'],
      ] as const) {
        deviceRegistryStore.add(sn, `r35-${sn.slice(-4)}`);
        deviceRegistryStore.setAccountId(sn, acct);
        profileStore.upsertBasics(acct, { nickname: nick, gender: '男孩' });
      }

      let curStream43f = '好的，今天先休息吧。明天我们去公园玩。';
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const b = String(init?.body ?? '');
        if (b.includes('"stream":true')) {
          return new Response(
            `data: {"choices":[{"delta":{"content":${JSON.stringify(curStream43f)}},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;

      // (1) P1-07: LeadingFillerStripper 剥离「好的，」
      const room43f1 = `sn-${sn43f1}-1797335701`;
      const tk43f1 = `${room43f1}:1`;
      await (
        await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room43f1}`, {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk43f1 },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '去玩吗' }], stream: true }),
        })
      ).text();
      const tr43f1 = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room43f1}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk43f1,
          user_text: '去玩吗',
          spoken_text: '今天先休息吧。',
          generated_text: '今天先休息吧。明天我们去公园玩。',
          feedback_gen: 0,
        }),
      });
      const j43f1 = (await tr43f1.json()) as { action: string };
      assert.equal(j43f1.action, 'truncated', 'P1-07(R35): Worker 去承接词后的 generated_text 必须正常 truncated');

      // (2) P1-08: 波浪号「～」切句跳过中间段
      curStream43f = '今天先休息吧～明天去公园吧～我们一起读书吧。';
      const room43f2 = `sn-${sn43f2}-1797335801`;
      const tk43f2 = `${room43f2}:1`;
      await (
        await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room43f2}`, {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk43f2 },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '今天做什么' }], stream: true }),
        })
      ).text();
      const tr43f2 = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room43f2}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk43f2,
          user_text: '今天做什么',
          spoken_text: '今天先休息吧～我们一起读书吧。',
          generated_text: '今天先休息吧～明天去公园吧～我们一起读书吧。',
          feedback_gen: 0,
        }),
      });
      const j43f2 = (await tr43f2.json()) as { action: string };
      assert.equal(j43f2.action, 'truncated', 'P1-08(R35): 波浪号分句跳过中间句必须正常 truncated');

      // (3) P1-08 否定前缀保护：「我不答应你明天滑冰」->「答应你明天滑冰」严禁被误判为承接词剥离或子串截断！
      curStream43f = '我不答应你明天滑冰';
      const room43f3 = `sn-${sn43f3}-1797335802`;
      const tk43f3 = `${room43f3}:1`;
      await (
        await app.request(`/v1/chat/completions?token=${encodeURIComponent(workerToken)}&room=${room43f3}`, {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'x-xiaoke-turn-key': tk43f3 },
          body: JSON.stringify({ model: 'xiaoke-ark', messages: [{ role: 'user', content: '明天滑冰吗' }], stream: true }),
        })
      ).text();
      const tr43f3 = await app.request(`/v1/internal/spoken-truncate?token=${encodeURIComponent(workerToken)}&room=${room43f3}`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          turn_key: tk43f3,
          user_text: '明天滑冰吗',
          spoken_text: '答应你明天滑冰',
          generated_text: '我不答应你明天滑冰',
          feedback_gen: 0,
        }),
      });
      const j43f3 = (await tr43f3.json()) as { action: string };
      assert.equal(j43f3.action, 'unchanged', 'P1-08(R35): 抹掉「我不」否定前缀的伪截断必须被拒绝为 unchanged');
      const asst43f3 = conversationStore
        .list({ accountId: acct43f3, limit: 10 })
        .find((m) => m.role === 'assistant' && m.turn_key === tk43f3);
      assert.equal(asst43f3?.text, '我不答应你明天滑冰');
    } finally {
      for (const { key, prev } of savedSearchFlags43) {
        const def = key.endsWith('allowlist') || key.endsWith('exclusions') ? '[]' : '';
        configStore.setFlag(key, prev ?? def, 'r35-restore');
      }
      globalThis.fetch = origFetch;
      if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
      else process.env.LLM_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
      if (prevSearchEnabled === undefined) delete process.env.SEARCH_ENABLED;
      else process.env.SEARCH_ENABLED = prevSearchEnabled;
      if (prevSearchTaskDb === undefined) delete process.env.SEARCH_TASK_DB_PATH;
      else process.env.SEARCH_TASK_DB_PATH = prevSearchTaskDb;
      if (prevSearchWorkerAcct === undefined) delete process.env.SEARCH_WORKER_ACCOUNT_ID;
      else process.env.SEARCH_WORKER_ACCOUNT_ID = prevSearchWorkerAcct;
      if (prevSearchDomains === undefined) delete process.env.SEARCH_ALLOWED_DOMAINS;
      else process.env.SEARCH_ALLOWED_DOMAINS = prevSearchDomains;
    }
  }

  console.log('spoken-truncate.test.ts: ALL 43 SUITES PASSED');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
