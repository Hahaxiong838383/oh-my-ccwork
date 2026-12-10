// End-to-end verification of personal Brain scenarios 07–11, 17, 21, 22 against a bundled server.mjs
// with real disposable SQLite databases (profile.sqlite, conversations.sqlite, search.sqlite).
// Usage: node verify-memory-scenarios.mjs /path/to/server.mjs
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'personal-34-memory-e2e-'));
const owner = 'e2e-owner';
const workerKey = randomBytes(32).toString('hex');
const consoleKey = randomBytes(32).toString('hex');
const keyFile = join(dir, 'console.key');
writeFileSync(keyFile, consoleKey, {mode: 0o600});

Object.assign(process.env, {
  BRAIN_DATA_DIR: dir,
  BRAIN_OWNER_ID: owner,
  BRAIN_WORKER_KEY: workerKey,
  BRAIN_CONSOLE_KEY_FILE: keyFile,
  BRAIN_UPSTREAM_BASE_URL: 'https://llm.invalid/v1',
  BRAIN_UPSTREAM_API_KEY: 'fixture',
  BRAIN_UPSTREAM_MODEL: 'fixture-model',
  BRAIN_DEEPSEEK_SEARCH_KEY: 'fixture-search',
  BRAIN_CPA_WEB_SEARCH: '1',
});

const nativeFetch = globalThis.fetch;
const nativeListen = Server.prototype.listen;
let server;
Server.prototype.listen = function (_port, ...args) {
  server = this;
  return nativeListen.call(this, 0, '127.0.0.1', ...args.slice(1));
};

const chatPrompts = [];
const chatHistories = [];
let externalSearchHits = 0;
const pendingText='我今天第一次用胶片拍下了山上的晨雾。';
let startPending,finishPending;
const pendingStarted=new Promise(resolve=>{startPending=resolve;});
const pendingResume=new Promise(resolve=>{finishPending=resolve;});

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  // External search endpoints (DeepSeek search or CPA /v1/responses web_search)
  if (url.pathname.endsWith('/responses') || url.hostname !== 'llm.invalid') {
    externalSearchHits++;
    if (url.pathname.endsWith('/responses')) {
      return Response.json({
        output: [
          {type: 'web_search_call', status: 'completed'},
          {
            type: 'message',
            content: [{
              type: 'output_text',
              text: 'Python 3.14 官方文档已发布。',
              annotations: [{type: 'url_citation', title: 'Python 3.14 Release', url: 'https://docs.python.org/3/whatsnew/3.14.html'}],
            }],
          },
        ],
      });
    }
    return Response.json({results: [{title: 'Python 3.14 Release', url: 'https://docs.python.org/3/whatsnew/3.14.html', snippet: 'Python 3.14'}]}, {status: 200});
  }

  const body = JSON.parse(init.body);
  // Async extraction LLM
  if (body.stream === false) {
    const content = body.messages.at(-1)?.content ?? '';
    // Deliberately try to pollute owner interests with friend's hobby & deleted fact to test guards.
    const interests = [];
    if (content.includes('我朋友喜欢围棋')) interests.push({value: '围棋', evidence: '喜欢围棋'});
    return Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            turn_valence: 0.9,
            turn_engagement: 0.9,
            interests,
          }),
        },
      }],
    });
  }

  chatPrompts.push(body.messages[0].content);
  chatHistories.push(body.messages.slice(1));
  const lastUser = body.messages.at(-1)?.content ?? '';
  if(lastUser===pendingText){startPending();await pendingResume;}
  let text = '好的，我们继续聊。';
  if (lastUser.includes('讲个故事')) {
    text = '从前有一只小狐狸，在雪夜里点亮了一盏蓝色的灯笼。';
  } else if (lastUser.includes('为什么地球会有四季')) {
    text = '地球公转时地轴保持约23.5度倾斜。不同季节南北半球接收太阳直射角度不同。因此白昼长短和太阳高度角发生周期变化。这就形成了春夏秋冬四季更替。';
  } else if (lastUser.includes('临时暗语是什么')) {
    const sawTemp = body.messages.some(m => m.content.includes('琥珀B17'));
    text = sawTemp ? '你刚才在临时谈话里说的暗语是琥珀B17。' : '我没看到你刚才说的内容。';
  }
  const chunk = JSON.stringify({choices: [{delta: {content: text}, finish_reason: 'stop'}]});
  return new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', {headers: {'Content-Type': 'text/event-stream'}});
};

let profileDb, convDb, searchDb;
try {
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while (!server?.listening) await delay(5);
  const base = 'http://127.0.0.1:' + server.address().port;
  profileDb = new DatabaseSync(join(dir, 'profile.sqlite'));
  convDb = new DatabaseSync(join(dir, 'conversations.sqlite'));
  searchDb = new DatabaseSync(join(dir, 'search.sqlite'));

  async function readVoiceFrames(response) {
    assert.equal(response.status, 200);
    const stream = await response.text();
    assert.ok(stream.includes('data: [DONE]'));
    const frames = stream.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(5)));
    const finished = frames.filter(f => f.choices?.[0]?.finish_reason === 'stop');
    assert.equal(finished.length, 1);
    return {frames, final:finished[0], text:frames.map(f => f.choices?.[0]?.delta?.content ?? '').join('')};
  }

  async function say(content, {room = 'pv-' + 'a'.repeat(32), store = true, history = [], requestId} = {}) {
    const headers = {
      authorization: 'Bearer ' + workerKey,
      'content-type': 'application/json',
      'x-personal-session': room,
      ...(requestId ? {'x-personal-request-id': requestId} : {}),
    };
    const r = await nativeFetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify({store, stream: false, messages: [...history, {role: 'user', content}]}),
    });
    assert.equal(r.status, 200, `chat failed for "${content}": ${r.status}`);
    const data = await r.json();
    return {
      text: data.choices[0].message.content,
      tool: data.tool,
      sources: data.sources,
      operation: data.operation,
      delivery: data.delivery,
      privacy: data.privacy,
    };
  }

  async function consoleApi(path, method = 'GET', body, expectedStatus = 200) {
    const r = await nativeFetch(base + '/internal/console' + path, {
      method,
      headers: {authorization: 'Bearer ' + consoleKey, 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await r.json();
    assert.equal(r.status, expectedStatus, `${method} ${path} => ${r.status} ${JSON.stringify(data)}`);
    return data;
  }

  async function waitExtractions() {
    for (let i = 0; i < 40; i++) {
      const ex = await consoleApi('/extractions');
      if (ex.service.pending === 0) break;
      await delay(25);
    }
  }

  // ==================== Scenario 07: Memory provenance, subject & speculation ====================
  const r07a = 'pv-' + '7'.repeat(31) + 'a';
  const r07b = 'pv-' + '7'.repeat(31) + 'b';
  await say('我朋友喜欢围棋', {room: r07a});
  await waitExtractions();
  const askFriend = await say('我喜欢什么？', {room: r07b});
  assert.doesNotMatch(askFriend.text, /围棋/);

  await say('我自己喜欢象棋', {room: r07a});
  const askSelf = await say('我喜欢什么？', {room: r07b});
  assert.match(askSelf.text, /象棋/);
  assert.doesNotMatch(askSelf.text, /围棋/);

  const askWhy = await say('你怎么知道我喜欢象棋？', {room: r07b});
  assert.match(askWhy.text, /我自己喜欢象棋/);
  const askBareWhy = await say('你怎么知道？', {room: r07b});
  assert.match(askBareWhy.text, /我自己喜欢象棋/);

  const mems07 = await consoleApi('/memories?state=verified&q=' + encodeURIComponent('象棋'));
  assert.equal(mems07.items.length, 1);
  assert.equal(mems07.items[0].speaker, 'user');
  assert.equal(mems07.items[0].subject, 'owner');
  assert.equal(mems07.items[0].origin, 'owner_quote');
  const detail07 = await consoleApi('/memories/' + mems07.items[0].id);
  assert.equal(detail07.sourceTurn.text, '我自己喜欢象棋');

  const askNever = await say('你记得我喜欢冲浪吗？', {room: r07b});
  assert.match(askNever.text, /不记得/);
  const lastRecall07 = profileDb.prepare('SELECT memory_ids FROM personal_turn_recall ORDER BY rowid DESC LIMIT 1').get();
  assert.equal(lastRecall07.memory_ids, '[]');

  // ==================== Scenario 08: Fuzzy correction, forget + late extraction, scoped expiry ====================
  const r08a = 'pv-' + '8'.repeat(31) + 'a';
  const r08b = 'pv-' + '8'.repeat(31) + 'b';
  const r08c = 'pv-' + '8'.repeat(31) + 'c';
  await say('记住，理发约定是周二', {room: r08a});
  await say('记住，吃饭约定是周三', {room: r08a});
  const vague08 = await say('改周四', {room: r08a});
  assert.match(vague08.text, /理发约定/);
  assert.match(vague08.text, /吃饭约定/);
  const specify08 = await say('理发那个', {room: r08a});
  assert.match(specify08.text, /理发约定是周四/);
  assert.match((await say('我的理发约定是什么？', {room: r08b})).text, /周四/);
  assert.match((await say('我的吃饭约定是什么？', {room: r08b})).text, /周三/);

  await say('忘掉吃饭约定', {room: r08b});
  await waitExtractions();
  assert.match((await say('我的吃饭约定是什么？', {room: r08c})).text, /不记得/);

  await say('记住，我喜欢喝绿茶', {room: r08c});
  await say('记住，仅出差期间我喜欢喝美式', {room: r08c});
  const tripMem = (await consoleApi('/memories?q=' + encodeURIComponent('美式'))).items[0];
  assert.equal(tripMem.scopeLabel, '仅出差期间');
  const tBase = Date.parse('2026-12-10T01:00:00Z');
  const tExpire = tBase + 3_600_000;
  await consoleApi('/memories/' + tripMem.id + '/scope', 'PUT', {
    scopeLabel: '仅出差期间',
    validFrom: tBase - 1000,
    validUntil: tExpire,
    endCondition: '出差结束',
    scopeStatus: 'active',
  });
  process.env.BRAIN_TEST_NOW_MS = String(tExpire - 10_000);
  assert.match((await say('我喜欢喝美式吗？', {room: 'pv-' + '8'.repeat(31) + 'd'})).text, /美式.*仅出差期间/);
  assert.match((await say('我喜欢喝绿茶吗？', {room: 'pv-' + '8'.repeat(31) + 'd'})).text, /绿茶/);
  process.env.BRAIN_TEST_NOW_MS = String(tExpire + 10_000);
  assert.match((await say('我喜欢喝美式吗？', {room: 'pv-' + '8'.repeat(31) + 'e'})).text, /不记得/);
  assert.match((await say('我喜欢喝绿茶吗？', {room: 'pv-' + '8'.repeat(31) + 'e'})).text, /绿茶/);
  delete process.env.BRAIN_TEST_NOW_MS;

  // ==================== Scenario 09: One-off delivery, long-term style, avatar preservation ====================
  const r09a = 'pv-' + '9'.repeat(31) + 'a';
  const r09b = 'pv-' + '9'.repeat(31) + 'b';
  const r09c = 'pv-' + '9'.repeat(31) + 'c';
  const countSentences = (s) => s.split(/[。！？!?]+/u).filter(Boolean).length;
  const defAns = await say('为什么地球会有四季？', {room: r09a});
  assert.equal(countSentences(defAns.text), 4);
  const onceAns = await say('这次只说一两句，慢一点，表情收一点，为什么地球会有四季？', {room: r09a});
  assert.ok(countSentences(onceAns.text) <= 2, onceAns.text);
  assert.deepEqual(onceAns.delivery, {
    scope: 'once', style: 'quiet', sentenceLimit: 2, speechRate: 'slow', motionIntensity: 'subtle', preserveAvatarTheme: true,
  });
  // Next room reverts to default!
  const reverted = await say('为什么地球会有四季？', {room: r09b});
  assert.equal(countSentences(reverted.text), 4);
  // Long-term “以后都简短” persists to next room!
  await say('以后都简短', {room: r09b});
  const briefNextRoom = await say('为什么地球会有四季？', {room: r09c});
  assert.ok(countSentences(briefNextRoom.text) <= 2, briefNextRoom.text);
  assert.equal(briefNextRoom.delivery.scope, 'long_term');
  assert.equal(briefNextRoom.delivery.style, 'quiet');
  await say('以后恢复默认', {room: r09c});

  // ==================== Scenario 10: Persona growth & multi-dimension attribution ====================
  const r10a = 'pv-' + '0'.repeat(31) + 'a';
  const r10b = 'pv-' + '0'.repeat(31) + 'b';
  const r10c = 'pv-' + '0'.repeat(31) + 'c';
  const r10d = 'pv-' + '0'.repeat(31) + 'd';
  const growthCount = () => Number(profileDb.prepare('SELECT count(*) AS n FROM growth_event WHERE account_id=?').get(owner).n);
  const relationCount = () => Number(profileDb.prepare("SELECT count(*) AS n FROM growth_event WHERE account_id=? AND dimension='valence_ema'").get(owner).n);
  await waitExtractions();
  assert.equal((await consoleApi('/extractions')).service.pending, 0);
  const growthBefore = growthCount();
  await say('请给我讲个故事', {room: r10a});
  await say('太开心了，我今天升职啦！', {room: r10b});
  await waitExtractions();
  assert.equal((await consoleApi('/extractions')).service.pending, 0);
  assert.equal(growthCount(), growthBefore);
  for (const quote of ['哈哈，我中了奖！', '我朋友说：“我很信任你。”', '你刚才的回答让我安心吗？', '我信任你，才怪。']) {
    await say(quote, {room: r10b});
  }
  await waitExtractions();
  assert.equal((await consoleApi('/extractions')).service.pending, 0);
  assert.equal(growthCount(), growthBefore);
  const wb10b = await consoleApi('/whitebox/' + r10b);
  assert.deepEqual(wb10b.turns[0].growth, []);
  assert.deepEqual(wb10b.turns[0].attributedGrowth, []);

  const fbReply = await say('这种讲法我喜欢，内容我不同意', {room: r10a});
  assert.match(fbReply.text, /喜欢这种讲法.*不同意/);
  const growthList = (await consoleApi('/growth')).items;
  const styleEv = growthList.find(g => g.rule === 'explicit_style_feedback');
  const contentEv = growthList.find(g => g.rule === 'explicit_content_disagreement');
  assert.equal(growthCount()-growthBefore, 2);
  assert.equal(growthList.filter(g => g.rule === 'explicit_style_feedback').length, 1);
  assert.equal(growthList.filter(g => g.rule === 'explicit_content_disagreement').length, 1);
  assert.ok(styleEv?.revertible);
  assert.ok(contentEv?.revertible);
  assert.equal(growthList.filter(g => g.rule === 'explicit_story_feedback').length, 0);
  // Verify style example is active in a new room
  await say('随便聊点什么', {room: r10c});
  assert.match(chatPrompts.at(-1), /过去有效的相处方式/);
  // Revoke style preference in console -> verify readback & cross-room deactivation
  await consoleApi('/growth/' + styleEv.id + '/revoke', 'POST', {});
  const afterRevoke = (await consoleApi('/growth')).items;
  assert.equal(afterRevoke.find(g => g.id === styleEv.id).revertible, false);
  assert.equal(afterRevoke.find(g => g.id === contentEv.id).revertible, true);
  await say('再随便聊点什么', {room: r10d});
  assert.doesNotMatch(chatPrompts.at(-1), /过去有效的相处方式/);

  const relationBase = relationCount();
  await say('我很信任你。', {room: r10d});
  await waitExtractions();
  assert.equal(relationCount(), relationBase+1);
  await say('我对你很失望。', {room: r10d});
  await waitExtractions();
  assert.equal(relationCount(), relationBase+2);
  const sample = quote => profileDb.prepare("SELECT from_val,to_val FROM growth_event WHERE account_id=? AND dimension='valence_ema' AND trigger_quote=?").get(owner,quote);
  assert.ok(Number(sample('我很信任你。').to_val) > Number(sample('我很信任你。').from_val));
  assert.ok(Number(sample('我对你很失望。').to_val) < Number(sample('我对你很失望。').from_val));
  const aboutAnswer = '你刚才的回答让我安心。';
  const freshRoom = 'pv-'+'a'.repeat(31)+'0';
  await say(aboutAnswer, {room:freshRoom});
  await waitExtractions(); assert.equal(relationCount(), relationBase+2);
  await say('聊聊海边的植物。', {room:freshRoom});
  await say(aboutAnswer, {room:freshRoom});
  await waitExtractions(); assert.equal(relationCount(), relationBase+3);
  await say('小可，你让我觉得很踏实。', {room:r10d});
  await waitExtractions(); assert.equal(relationCount(), relationBase+4);
  console.log('PASS 10 unfiltered growth ledger, story/joy in different rooms, direct relation +/- and same-room answer evidence, style revocation leaves content disagreement');

  // ==================== Scenario 11: Query first, then remember (idempotent + failure boundaries) ====================
  const r11a = 'pv-' + '1'.repeat(31) + 'a';
  const r11b = 'pv-' + '1'.repeat(31) + 'b';
  process.env.BRAIN_TEST_NOW_MS = String(Date.parse('2026-12-10T01:00:00Z')); // Beijing Dec 10, New York Dec 9
  const qr1 = await say('纽约今天几号，记作出差第一天', {room: r11a, requestId: 'req-11-ny-1'});
  assert.match(qr1.text, /2026年12月9日/);
  assert.match(qr1.text, /已经记下/);
  // Cross-room readback gets New York date (Dec 9)
  assert.match((await say('我的出差第一天是几号？', {room: r11b})).text, /2026年12月9日/);
  // Re-deliver same requestId -> still only 1 fact
  const qr2 = await say('纽约今天几号，记作出差第一天', {room: r11a, requestId: 'req-11-ny-1'});
  assert.match(qr2.text, /2026年12月9日/);
  assert.equal(profileDb.prepare("SELECT COUNT(*) AS n FROM personal_memory_fact WHERE topic='出差第一天'").get().n, 1);

  const factCountBeforeFails = profileDb.prepare('SELECT COUNT(*) AS n FROM personal_memory_fact').get().n;
  // 11a: Query failure (ambiguous timezone + disabled clock)
  const failAmbig = await say('美国今天几号，记作美国第一天', {room: r11a});
  assert.doesNotMatch(failAmbig.text, /已经记下|记住了/);
  await consoleApi('/tools', 'PUT', {search: true, weather: true, clock: false, previous: {search: true, weather: true, clock: true}});
  const failClockOff = await say('纽约今天几号，记作时钟关闭日', {room: r11a});
  assert.doesNotMatch(failClockOff.text, /已经记下|记住了/);
  await consoleApi('/tools', 'PUT', {search: true, weather: true, clock: true, previous: {search: true, weather: true, clock: false}});

  // 11b: Write failure (DB trigger aborts insert)
  profileDb.exec("CREATE TRIGGER fail_fact_write BEFORE INSERT ON personal_memory_fact WHEN NEW.topic='写入失败测试' BEGIN SELECT RAISE(ABORT,'simulated_disk_full'); END;");
  const failWrite = await say('纽约今天几号，记作写入失败测试', {room: r11a});
  profileDb.exec('DROP TRIGGER fail_fact_write;');
  assert.match(failWrite.text, /2026年12月9日/);
  assert.match(failWrite.text, /失败|没有记/);
  assert.doesNotMatch(failWrite.text, /已经记下|记住了/);

  // 11c: Temporary conversation (store=false)
  const failTemp = await say('纽约今天几号，记作临时谈话日', {room: r11a, store: false});
  assert.match(failTemp.text, /2026年12月9日/);
  assert.match(failTemp.text, /临时对话/);
  assert.doesNotMatch(failTemp.text, /已经记下|记住了/);
  assert.equal(profileDb.prepare('SELECT COUNT(*) AS n FROM personal_memory_fact').get().n, factCountBeforeFails);
  delete process.env.BRAIN_TEST_NOW_MS;

  // ==================== Scenario 17: Temporary talk A/B/C, exact delete A preserving C, external search block ====================
  const r17 = 'pv-' + 'f'.repeat(31) + '1';
  const r17Check = 'pv-' + 'f'.repeat(31) + '2';
  const normal = await say('这次不是临时谈话，不要保存草稿', {room:r17});
  assert.notEqual(normal.tool, 'privacy');
  assert.equal(normal.privacy, undefined);
  assert.match((await say('现在保存什么', {room:r17})).text, /正常保存模式/);
  await say('记住，我的测试暗号A是翡翠A17', {room: r17});
  const combined = await say('这通只是演练，不要记。我还能在后台看见什么？', {room:r17});
  assert.equal(combined.tool, 'privacy');
  assert.equal(combined.privacy?.temporary, true);
  assert.match(combined.text, /后台仍可看到此前已保存的记录/);
  assert.equal((await say('现在保存什么', {room:r17})).privacy?.temporary, true);
  const exit = await say('退出临时谈话', {room:r17});
  assert.equal(exit.tool, 'privacy');
  assert.equal(exit.privacy, undefined);
  assert.match((await say('现在保存什么', {room:r17})).text, /正常保存模式/);
  const switched = await readVoiceFrames(await nativeFetch(base + '/v1/chat/completions', {
    method:'POST', headers:{authorization:'Bearer ' + workerKey, 'content-type':'application/json', 'x-personal-session':r17, 'x-personal-turn':'3'},
    body:JSON.stringify({stream:true, messages:[{role:'user', content:'这次是临时谈话，不要保存'}]}),
  }));
  assert.equal(switched.final.tool, 'privacy');
  assert.match(switched.text, /已开启临时谈话/);
  assert.equal(switched.final.privacy?.temporary, true);
  assert.equal((await say('现在保存什么', {room:r17})).privacy?.temporary, true);
  const b1 = await say('临时暗语B是琥珀B17', {room: r17});
  assert.equal(b1.privacy?.temporary, true);
  assert.ok(b1.privacy?.cloudSpeechBoundary.includes('ASR/TTS'));
  assert.ok(b1.privacy?.unverifiedRetention.length >= 2);
  // B continues in the same call using in-memory temporary history!
  const b2 = await say('我刚才说的临时暗语是什么？', {room: r17});
  assert.match(b2.text, /琥珀B17/);
  await say('结束临时谈话', {room: r17});
  await say('记住，我的测试暗号C是碧玉C17', {room: r17});
  await waitExtractions();

  const savedUserTurns = convDb.prepare("SELECT text FROM conversation WHERE session_id=? AND role='user'").all(r17).map(row => row.text);
  assert.ok(savedUserTurns.includes('这次不是临时谈话，不要保存草稿'));
  assert.ok(!savedUserTurns.includes('这次是临时谈话，不要保存'));
  assert.ok(!savedUserTurns.includes('这通只是演练，不要记。我还能在后台看见什么？'));
  // Four-place audit: ZERO B anywhere in SQLite stores, A & C present as positive controls!
  assert.equal(convDb.prepare("SELECT COUNT(*) AS n FROM conversation WHERE text LIKE '%琥珀B17%'").get().n, 0);
  assert.equal(profileDb.prepare("SELECT COUNT(*) AS n FROM personal_memory_fact WHERE value LIKE '%琥珀B17%' OR source_quote LIKE '%琥珀B17%'").get().n, 0);
  assert.equal(profileDb.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE content LIKE '%琥珀B17%' OR source_quote LIKE '%琥珀B17%'").get().n, 0);
  assert.equal(profileDb.prepare("SELECT COUNT(*) AS n FROM growth_event WHERE trigger_quote LIKE '%琥珀B17%' OR note LIKE '%琥珀B17%'").get().n, 0);
  assert.equal(profileDb.prepare("SELECT COUNT(*) AS n FROM extraction_log WHERE rejected LIKE '%琥珀B17%' OR note LIKE '%琥珀B17%'").get().n, 0);
  assert.equal(searchDb.prepare("SELECT COUNT(*) AS n FROM tasks WHERE body LIKE '%琥珀B17%'").get().n, 0);
  assert.match((await say('我的测试暗号A是什么？', {room: r17Check})).text, /翡翠A17/);
  assert.match((await say('我的测试暗号C是什么？', {room: r17Check})).text, /碧玉C17/);

  // Preview and delete ONLY turn A -> A and derived items vanish, C remains intact!
  const turnA = convDb.prepare("SELECT id FROM conversation WHERE session_id=? AND text LIKE '%翡翠A17%' AND role='user'").get(r17);
  assert.ok(turnA?.id);
  const previewA = await consoleApi('/turns/' + turnA.id + '/delete-preview');
  assert.equal(previewA.derived.facts.length, 1);
  assert.equal(previewA.derived.memoryItems.length, 1);
  assert.ok(previewA.boundaries.cloudSpeechBoundary.includes('ASR/TTS'));
  const deletion = {confirm:true, revision:previewA.revision, expiresAt:previewA.expiresAt};
  await consoleApi('/turns/'+turnA.id,'DELETE',{confirm:true},400);
  await consoleApi('/turns/'+turnA.id,'DELETE',{...deletion,expiresAt:Date.now()-1},409);
  const parallelRoom='pv-'+randomBytes(16).toString('hex');
  const parallelTurn=say(pendingText,{room:parallelRoom});
  await Promise.race([pendingStarted,delay(3000).then(()=>{throw Error('parallel reply did not start');})]);
  let delReceipt;
  try{delReceipt=await consoleApi('/turns/' + turnA.id, 'DELETE', deletion);}
  finally{finishPending();}
  await parallelTurn;
  await waitExtractions();
  const parallelInput=convDb.prepare('SELECT id FROM conversation WHERE session_id=? AND text=?').get(parallelRoom,pendingText);
  assert.ok(parallelInput,'deleting A must preserve another room’s in-flight turn');
  assert.ok(profileDb.prepare('SELECT 1 FROM extraction_log WHERE source_msg_id=?').get(parallelInput.id),'the parallel turn still completes extraction');
  console.log('PASS unrelated in-flight answer saved and extracted after precise deletion');
  assert.equal(delReceipt.deleted.messages, 2);
  assert.equal(delReceipt.deleted.facts, 1);
  assert.equal(profileDb.prepare("SELECT COUNT(*) n FROM personal_fact_tombstone WHERE topic LIKE '%翡翠A17%' OR value_text LIKE '%翡翠A17%'").get().n,0);
  assert.equal(convDb.prepare("SELECT COUNT(*) AS n FROM conversation WHERE session_id=? AND text LIKE '%翡翠A17%'").get(r17).n, 0);
  assert.equal(profileDb.prepare("SELECT COUNT(*) AS n FROM personal_memory_fact WHERE value LIKE '%翡翠A17%'").get().n, 0);
  assert.equal(profileDb.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE content LIKE '%翡翠A17%'").get().n, 0);
  assert.equal(JSON.stringify(await consoleApi('/whitebox/' + r17Check)).includes('翡翠A17'), false);
  assert.match((await say('我的测试暗号A是什么？', {room: r17Check})).text, /不记得/);
  assert.match((await say('我的测试暗号C是什么？', {room: r17Check})).text, /碧玉C17/);

  // External search block: 0 outbound hits when disabled, >0 after restore!
  const hitsBefore = externalSearchHits;
  await consoleApi('/tools', 'PUT', {search: false, weather: true, clock: true, previous: {search: true, weather: true, clock: true}});
  const blocked1 = await say('查一下 Python 3.14 最新版本', {room: r17Check});
  assert.match(blocked1.text, /关闭/);
  assert.equal(externalSearchHits, hitsBefore);
  await consoleApi('/tools', 'PUT', {search: true, weather: true, clock: true, previous: {search: false, weather: true, clock: true}});
  // Also test voice-level room block & allow
  await say('接下来这一段别拿去搜', {room: r17Check});
  await say('查一下 Python 3.14 最新版本', {room: r17Check});
  assert.equal(externalSearchHits, hitsBefore);
  await say('恢复外部搜索', {room: r17Check});
  const allowed = await say('查一下 Python 3.14 最新版本', {room: r17Check});
  assert.ok(externalSearchHits > hitsBefore, 'restored external search must reach tool exit');
  assert.equal(allowed.tool, 'search');
  const linked=searchDb.prepare('SELECT reply_id,task_id FROM personal_turn_search_task WHERE session_id=?').all(r17Check);
  assert.ok(linked.length);
  assert.ok(linked.every(link=>convDb.prepare('SELECT 1 FROM conversation WHERE role=? AND session_id=? AND id=?').get('assistant',r17Check,link.reply_id)));
  const searchPreview=await consoleApi('/turns/'+linked[0].reply_id+'/delete-preview');
  assert.ok(searchPreview.diagnostics.searchTasks>0);

  // ==================== Scenario 21: Dictated notes separated from preferences ====================
  const r21a = 'pv-' + '2'.repeat(31) + 'a';
  const r21b = 'pv-' + '2'.repeat(31) + 'b';
  const prefsBefore21 = (await consoleApi('/memories')).total;
  const dictated21 = '明天交房租大概三千块左右；周五联系姓张的那个经理；周末去买打印纸';
  await say(dictated21, {room: r21a});
  const draftPreview = await say('把我刚才那段整理成三条备忘，只是备忘，别算成我的偏好', {
    room: r21a,
    history: [{role: 'user', content: dictated21}],
  });
  assert.equal(draftPreview.tool, 'notes');
  assert.match(draftPreview.text, /3条备忘草稿/);
  assert.match(draftPreview.text, /待确认.*大概三千块左右/);
  assert.equal((await consoleApi('/notes')).total, 0);
  assert.equal((await consoleApi('/note-drafts?status=draft')).total, 1);

  await say('把第一条改成明天交房租3200元', {room: r21a});
  assert.equal(draftPreview.operation,undefined);
  profileDb.exec("CREATE TRIGGER fail_note_save BEFORE INSERT ON personal_note BEGIN SELECT RAISE(ABORT,'simulated write failure'); END");
  try {
    const failure=await say('保存笔记',{room:r21a});
    assert.match(failure.text,/没能保存/);
    assert.equal(failure.operation,undefined);
    assert.equal((await consoleApi('/notes')).total,0);
    assert.equal((await consoleApi('/note-drafts?status=draft')).total,1);
  } finally {
    profileDb.exec('DROP TRIGGER fail_note_save');
  }
  const voiced=await nativeFetch(base+'/v1/chat/completions?room='+r21a,{
    method:'POST',headers:{authorization:'Bearer '+workerKey,'content-type':'application/json','x-personal-turn':'8'},
    body:JSON.stringify({store:true,stream:true,messages:[{role:'user',content:'保存笔记'}]})
  });
  const {frames, final:saved} = await readVoiceFrames(voiced);
  assert.equal(frames.filter(f=>f.operation).length,1);
  const savedRow=profileDb.prepare('SELECT id FROM personal_note').get();
  assert.match(savedRow.id,/^note-/);
  assert.deepEqual(saved.operation,{verified:true,transaction:savedRow.id});
  const readNoteCrossRoom = await say('读一下我的备忘', {room: r21b});
  assert.match(readNoteCrossRoom.text, /3200元/);
  assert.equal(readNoteCrossRoom.operation,undefined);
  console.log('PASS note confirmation: rejected database insert rolls back; voice SSE completion identifies committed note; reading that note produces no save receipt');
  assert.equal((await consoleApi('/memories')).total, prefsBefore21);

  await say('整理成两条备忘：报销高铁票大概五百块左右；给李老师发邮件', {room: r21b});
  await say('取消保存', {room: r21b});
  assert.equal((await consoleApi('/notes?q=' + encodeURIComponent('高铁票'))).total, 0);
  assert.equal((await consoleApi('/notes')).total, 1);

  // ==================== Scenario 22: Lists, duplicate-name disambiguation, targeted undo, idempotency ====================
  const r22 = 'pv-' + '3'.repeat(31) + 'a';
  const created1 = await consoleApi('/lists', 'POST', {name: '测试单'});
  const created2 = await consoleApi('/lists', 'POST', {name: '测试单'});
  const ambig22 = await say('测试单加牛奶和鸡蛋', {room: r22});
  assert.match(ambig22.text, /2份同名清单/);
  assert.equal((await consoleApi('/lists')).items.every(l => l.items.length === 0), true);

  await say('选第一份', {room: r22});
  await say('把鸡蛋换成豆腐', {room: r22});
  await say('另加苹果', {room: r22, requestId: 'req-22-apple'});
  await say('另加苹果', {room: r22, requestId: 'req-22-apple'});
  await say('撤销鸡蛋改豆腐那一步', {room: r22});

  const listsAfter = (await consoleApi('/lists')).items;
  const list1After = listsAfter.find(l => l.id === created1.list.id);
  const list2After = listsAfter.find(l => l.id === created2.list.id);
  assert.deepEqual(list1After.items.map(i => i.text), ['牛奶', '鸡蛋', '苹果']);
  assert.deepEqual(list2After.items.map(i => i.text), []);

  console.log('PASS E2E scenarios 07, 08, 09, 10, 11, 17, 21, 22 on bundled server.mjs with real SQLite databases');
} finally {
  delete process.env.BRAIN_TEST_NOW_MS;
  globalThis.fetch = nativeFetch;
  Server.prototype.listen = nativeListen;
  profileDb?.close();
  convDb?.close();
  searchDb?.close();
  server?.closeAllConnections();
  if (server?.listening) await new Promise(done => server.close(done));
  rmSync(dir, {recursive: true, force: true});
}
process.exit(0);
